import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOSTED_SPEECH_CLIPS_PER_HOUR, HOSTED_SPEECH_MAX_BYTES, HOSTED_SPEECH_SECONDS_PER_HOUR, NOVA3_MODEL, UNSURE_WORD_CONFIDENCE, WHISPER_MODEL, hostedSpeechStatus, unsureSpans, sniffAudio, transcribeClip, type AiBinding, type ReadLimited } from "./hosted-speech-server";
import { applyQuota, emptyQuota, memoryQuota, type QuotaState } from "./speech-quota";

const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, "../../test/fixtures/audio", name)));
const practice = { JOBGUARD_ENV: "synthetic_demo", JOBGUARD_HOSTED_SPEECH: "workers-ai" };
const clip = fixture("chrome-mediarecorder-6s.webm"); // a real Chrome MediaRecorder clip, 6.2 s
const webmHeaderOnly = (size: number) => { const bytes = new Uint8Array(size).fill(7); bytes.set([0x1a, 0x45, 0xdf, 0xa3]); return bytes; };
// The 140 s clip with its TimecodeScale edited from 1,000,000 to 1,000, so its timestamps claim 0.14 s.
const forgedLongClip = () => {
  const bytes = fixture("opus-140s-low-bitrate.webm");
  const at = bytes.findIndex((_, i) => [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40].every((b, j) => bytes[i + j] === b));
  if (at < 0) throw new Error("fixture changed");
  bytes.set([0x83, 0x00, 0x03, 0xe8], at + 3);
  return bytes;
};
const body = (bytes: Uint8Array): ReadLimited => async max => bytes.byteLength > max ? "too_large" : bytes.slice();
const nova = (text: string, end = 6) => ({ results: { channels: [{ alternatives: [{ transcript: text, confidence: 0.9, words: [{ word: "x", start: 0, end }] }] }] } });
const NOON = Date.UTC(2026, 10, 30, 12);
let ids = 0;
function call(overrides: Partial<Parameters<typeof transcribeClip>[0]> & { state?: QuotaState } = {}) {
  const { state, ...rest } = overrides;
  return transcribeClip({
    env: practice, ai: null, quota: memoryQuota(state), checkedOrigin: true, contentType: "audio/webm;codecs=opus", declaredSeconds: "6",
    contentLength: String(clip.byteLength), search: "", authenticate: async () => "principal-1", readBody: body(clip), now: () => NOON,
    holdId: () => `hold-${++ids}`, ...rest,
  });
}
const ai = (run: AiBinding["run"]) => ({ run: vi.fn(run) });
const ok = (name: string) => name === NOVA3_MODEL ? nova("words") : { text: "words" };

afterEach(() => vi.restoreAllMocks());

describe("hosted speech route rules", () => {
  it("refuses unless opted in, cross-origin, bad requests, unauthenticated sessions, missing quota, and wrong or oversize audio, before any model call", async () => {
    const model = ai(async () => nova("x"));
    const unauthenticated = { status: 401, body: { code: "UNAUTHENTICATED", fallback: true } };
    for (const [overrides, status, code] of [
      [{ env: { JOBGUARD_ENV: "production", JOBGUARD_HOSTED_SPEECH: "workers-ai" } }, 404, "NOT_AVAILABLE"],
      [{ env: { JOBGUARD_ENV: "synthetic_demo" } }, 404, "NOT_AVAILABLE"],
      [{ checkedOrigin: false }, 403, "FORBIDDEN"],
      [{ search: "?x=1" }, 400, "INVALID_CLIP"],
      [{ contentType: "audio/wav" }, 415, "UNSUPPORTED_AUDIO"],
      [{ contentType: null }, 415, "UNSUPPORTED_AUDIO"],
      [{ declaredSeconds: null }, 400, "INVALID_CLIP"],
      [{ declaredSeconds: "121" }, 413, "CLIP_TOO_LONG"],
      [{ contentLength: String(HOSTED_SPEECH_MAX_BYTES + 1) }, 413, "CLIP_TOO_LARGE"],
      [{ quota: null }, 503, "SPEECH_UNAVAILABLE"],
      [{ authenticate: async () => unauthenticated }, 401, "UNAUTHENTICATED"],
      [{ contentLength: null, readBody: body(webmHeaderOnly(HOSTED_SPEECH_MAX_BYTES + 1)) }, 413, "CLIP_TOO_LARGE"],
      [{ contentLength: null, readBody: body(webmHeaderOnly(700 * 1024)) }, 413, "CLIP_TOO_LARGE"],
      [{ readBody: body(new Uint8Array(0)) }, 400, "INVALID_CLIP"],
      [{ readBody: body(new Uint8Array(8_000).fill(1)) }, 415, "UNSUPPORTED_AUDIO"],
      [{ contentType: "audio/ogg" }, 415, "UNSUPPORTED_AUDIO"],
      // A genuine 140-second Opus recording at a very low bitrate fits the byte cap; its own length refuses it.
      [{ declaredSeconds: "10", readBody: body(fixture("opus-140s-low-bitrate.webm")) }, 413, "CLIP_TOO_LONG"],
      [{ declaredSeconds: "10", readBody: body(forgedLongClip()) }, 413, "CLIP_TOO_LONG"],
      // Containers with a video track.
      [{ readBody: body(fixture("video-1s.webm")) }, 415, "UNSUPPORTED_AUDIO"],
      [{ contentType: "audio/mp4", readBody: body(fixture("video-1s.mp4")) }, 415, "UNSUPPORTED_AUDIO"],
      [{ cancelled: () => true }, 499, "CANCELLED"],
    ] as const) {
      const answer = await call({ ai: model, ...overrides });
      expect(answer).toEqual({ status, body: { code, fallback: true } });
    }
    expect(model.run).not.toHaveBeenCalled();
  });

  it("does not read the body when the session is not authenticated", async () => {
    const readBody = vi.fn(body(clip));
    await call({ ai: ai(async () => nova("x")), authenticate: async () => ({ status: 401, body: { code: "UNAUTHENTICATED", fallback: true } }), readBody });
    expect(readBody).not.toHaveBeenCalled();
  });

  it("recognises the containers MediaRecorder produces", () => {
    expect(sniffAudio(clip)).toBe("audio/webm");
    expect(sniffAudio(fixture("opus-2_5s.ogg"))).toBe("audio/ogg");
    expect(sniffAudio(fixture("aac-fragmented-2_5s.mp4"))).toBe("audio/mp4");
    expect(sniffAudio(new TextEncoder().encode("RIFF....WAVE"))).toBeNull();
  });

  // Q134: figure words heard below the threshold come back as spans of the returned text.
  describe("unsure figure words", () => {
    it("places words on a real Nova-3 smart_format answer (8 Dec probe on Workers AI), skipping the article \"a\"", () => {
      // Recorded shape: transcript plus words[] with word, punctuated_word, confidence, start, end. Confidences lowered here.
      const transcript = "Right. Fit new toilet, 150 pounds. Fit outside light, a £120, and 12 meters of skirting at $6.50 a meter.";
      const real: [string, string, number][] = [["right", "Right.", 0.98], ["fit", "Fit", 0.98], ["new", "new", 0.9], ["toilet", "toilet,", 0.96], ["150", "150", 0.99],
        ["pounds", "pounds.", 0.95], ["fit", "Fit", 0.99], ["outside", "outside", 0.99], ["light", "light,", 0.99], ["a", "a", 0.3], ["£120", "£120,", 0.42],
        ["and", "and", 0.99], ["12", "12", 0.31], ["meters", "meters", 0.99], ["of", "of", 0.99], ["skirting", "skirting", 0.99], ["at", "at", 0.99],
        ["$6.50", "$6.50", 0.99], ["a", "a", 0.2], ["meter", "meter.", 0.99]];
      const words = real.map(([word, punctuated_word, confidence], i) => ({ word, punctuated_word, confidence, start: i * 0.3, end: i * 0.3 + 0.3 }));
      expect(unsureSpans(transcript, words).map(span => transcript.slice(span.start, span.end))).toEqual(["£120", "12"]);
    });
    const w = (punctuated_word: string, confidence: number) => ({ word: punctuated_word.toLowerCase().replace(/[^\p{L}\d]/gu, ""), punctuated_word, confidence, start: 0, end: 1 });
    // The shape the 8 Dec Workers AI probe returned: smart_format writes "150 pounds" and "2,000 pounds".
    const transcript = " Fit new toilet, 150 pounds. Plastering, 2,000 pounds.";
    const words = [w("Fit", 0.98), w("new", 0.9), w("toilet,", 0.97), w("150", 0.4), w("pounds.", 0.99), w("Plastering,", 0.95), w("2,000", 0.59), w("pounds.", 0.98)];
    it("places each word in order and marks low-confidence figures on the trimmed text", () => {
      const spans = unsureSpans(transcript, words), text = transcript.trim();
      expect(spans.map(span => text.slice(span.start, span.end))).toEqual(["150", "2,000"]);
    });
    it("uses one threshold: 0.6 is sure, 0.59 is not; a non-figure word is never marked", () => {
      expect(UNSURE_WORD_CONFIDENCE).toBe(0.6);
      expect(unsureSpans("Fit 150 pounds", [w("Fit", 0.1), w("150", 0.6), w("pounds", 0.59)]).map(span => "Fit 150 pounds".slice(span.start, span.end))).toEqual(["pounds"]);
    });
    it("gives no spans if any word can't be placed, or with no words (today's behaviour)", () => {
      expect(unsureSpans("Fit 150 pounds", [w("Fit", 0.9), w("£150", 0.1), w("pounds", 0.9)])).toEqual([]);
      expect(unsureSpans("Fit 150 pounds", undefined)).toEqual([]);
      expect(unsureSpans("Fit 150 pounds", [{ word: "x", start: 0, end: 1 }])).toEqual([]);
    });
    it("returns the spans with the text from Nova-3, and leaves the field out when there are none", async () => {
      const result = { results: { channels: [{ alternatives: [{ transcript, confidence: 0.9, words }] }] } };
      const answer = await call({ ai: ai(async () => result) });
      expect(answer.body).toEqual({ text: transcript.trim(), engine: "nova-3", unsure: unsureSpans(transcript, words) });
      const sure = await call({ ai: ai(async () => nova("Fit new toilet, 150 pounds.")) });
      expect(sure.body).not.toHaveProperty("unsure");
    });
  });
  it("uses Nova-3 with UK English for a clip whose length is read from the audio, keeping punctuation and numbers", async () => {
    const model = ai(async () => nova(" Kitchen. Fit new worktop, £600. "));
    expect(await call({ ai: model })).toEqual({ status: 200, body: { text: "Kitchen. Fit new worktop, £600.", engine: "nova-3" } });
    const [name, input] = model.run.mock.calls[0]!;
    expect(name).toBe(NOVA3_MODEL);
    expect(input).toMatchObject({ language: "en-GB", smart_format: true, punctuate: true, numerals: true, audio: { contentType: "audio/webm" } });
    for (const [type, file] of [["audio/ogg", "opus-2_5s.ogg"], ["audio/mp4", "aac-fragmented-2_5s.mp4"], ["audio/mp4", "aac-2_5s.m4a"]] as const) {
      const again = ai(async () => nova("words"));
      expect((await call({ ai: again, contentType: type, readBody: body(fixture(file)) })).body.engine).toBe("nova-3");
    }
  });

  it("refuses a clip whose length cannot be read from its frames, before any model call or charge", async () => {
    // A laced WebM block: the real 6.2 s clip with its first SimpleBlock's lacing bits set, so its frames are not counted.
    const laced = clip.slice();
    const at = laced.findIndex((v, i) => v === 0xa3 && laced[i + 2] === 0x81 && (laced[i + 5]! & 0x06) === 0);
    expect(at).toBeGreaterThan(0);
    laced[at + 5]! |= 0x02;
    for (const bytes of [webmHeaderOnly(8_000), laced]) {
      const state = emptyQuota(), model = ai(async (name: string) => ok(name));
      expect(await call({ ai: model, state, readBody: body(bytes), contentLength: String(bytes.byteLength) })).toEqual({ status: 415, body: { code: "UNREADABLE_AUDIO", fallback: true } });
      expect(model.run).not.toHaveBeenCalled();
      expect(state.neurons).toBe(0);
    }
  });

  it("falls back to Whisper turbo when Nova-3 refuses or answers in another shape", async () => {
    for (const first of [async () => { throw new Error("language not supported"); }, async () => ({ unexpected: true })]) {
      const model = ai(async (name: string) => name === NOVA3_MODEL ? first() : { text: "Bathroom, new suite supply and fit, 85 pounds each." });
      expect(await call({ ai: model })).toEqual({ status: 200, body: { text: "Bathroom, new suite supply and fit, 85 pounds each.", engine: "whisper-large-v3-turbo" } });
      const [name, input] = model.run.mock.calls[1]!;
      expect(name).toBe(WHISPER_MODEL);
      expect(input).toMatchObject({ language: "en", vad_filter: true });
      expect(String((input as { initial_prompt: string }).initial_prompt)).toContain("pounds");
    }
  });

  it("a Nova-3 call past the deadline is not followed by a second model call on the same clip", async () => {
    const model = ai(async (name: string) => name === NOVA3_MODEL ? new Promise(() => {}) : { text: "w" });
    expect(await call({ ai: model, deadlineMs: 20 })).toEqual({ status: 504, body: { code: "SPEECH_TIMED_OUT", fallback: true } });
    expect(model.run).toHaveBeenCalledTimes(1);
  });

  it("does not send the clip to Whisper after the person cancelled", async () => {
    let aborted = false;
    const model = ai(async (name: string) => { if (name === NOVA3_MODEL) { aborted = true; throw new Error("x"); } return { text: "w" }; });
    expect(await call({ ai: model, cancelled: () => aborted })).toEqual({ status: 499, body: { code: "CANCELLED", fallback: true } });
    expect(model.run).toHaveBeenCalledTimes(1);
  });

  it("a model failure returns the fallback signal and logs nothing from the clip", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    expect(await call({ ai: ai(async () => { throw new Error("boom"); }) })).toEqual({ status: 502, body: { code: "SPEECH_FAILED", fallback: true } });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(await call({ ai: null })).toEqual({ status: 503, body: { code: "SPEECH_UNAVAILABLE", fallback: true } });
  });

  it("refuses an MP4 whose frames cannot be counted, before any model call or charge", async () => {
    // An MP4 sample entry with an unknown sound-entry version: the frames are not counted, so the length is unbounded.
    const bytes = fixture("aac-fragmented-2_5s.mp4");
    const mp4a = bytes.findIndex((_, i) => [0x6d, 0x70, 0x34, 0x61].every((c, j) => bytes[i + j] === c));
    bytes[mp4a + 4 + 9] = 7;
    const state = emptyQuota(), model = ai(async (name: string) => ok(name));
    const answer = await call({ ai: model, state, contentType: "audio/mp4", readBody: body(bytes), contentLength: String(bytes.byteLength) });
    expect(answer).toEqual({ status: 415, body: { code: "UNREADABLE_AUDIO", fallback: true } });
    expect(model.run).not.toHaveBeenCalled();
    expect(state.neurons).toBe(0);
  });

  it("names a quota Worker that cannot answer, instead of calling it a used allowance", async () => {
    const broken = { run: async () => ({ ok: false, code: "BAD_REQUEST" as const }) };
    expect(await call({ ai: ai(async (name: string) => ok(name)), quota: broken })).toEqual({ status: 503, body: { code: "QUOTA_UNAVAILABLE", fallback: true } });
  });

  it("a route from before seconds were counted still reserves: each clip counts 45 s, its old 20 an hour", () => {
    const state = emptyQuota();
    for (let i = 0; i < 20; i++) expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 1, now: NOON, id: `o${i}` })).toEqual({ ok: true });
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 1, now: NOON, id: "o20" })).toEqual({ ok: false, code: "TOO_MANY_CLIPS" });
  });

  it("two Worker instances share one quota: the hourly audio-seconds limit holds across them, also for overlapping uploads", async () => {
    const shared = emptyQuota(), model = ai(async (name: string) => ok(name));
    // Two instances = two route calls with their own memory, both reaching the same quota state (the Durable Object).
    const instance = () => memoryQuota(shared);
    // This session has already sent all but 21 s this hour; the 6.2 s clip is charged as 7 s, so exactly 3 more fit.
    applyQuota(shared, { op: "reserve", principal: "principal-1", neurons: 0, seconds: HOSTED_SPEECH_SECONDS_PER_HOUR - 21, now: NOON, id: "earlier" });
    const overlapping = Array.from({ length: 6 }, (_, i) => call({ ai: model, quota: instance(), holdId: () => `h${i}` }));
    const answers = await Promise.all(overlapping);
    expect(answers.filter(answer => answer.status === 200)).toHaveLength(3);
    expect(answers.filter(answer => answer.body.code === "TOO_MANY_CLIPS")).toHaveLength(3);
    const heard = shared.hours["principal-1"]!.reduce((sum, item) => sum + item.seconds, 0);
    expect(heard).toBe(HOSTED_SPEECH_SECONDS_PER_HOUR);
    expect((await hostedSpeechStatus(practice, model, instance(), "principal-1", NOON)).body.available).toBe(false);
    expect((await hostedSpeechStatus(practice, model, instance(), "principal-2", NOON)).body.available).toBe(true);
    expect((await call({ ai: model, quota: instance(), now: () => NOON + 3_660_000 })).status).toBe(200);
  });

  it("many short clips cost the same hourly allowance as one long one", () => {
    const short = emptyQuota(), long = emptyQuota();
    for (let i = 0; i < 9; i++) expect(applyQuota(short, { op: "reserve", principal: "a", neurons: 1, seconds: 100, now: NOON, id: `s${i}` })).toEqual({ ok: true });
    expect(applyQuota(short, { op: "reserve", principal: "a", neurons: 1, seconds: 1, now: NOON, id: "s9" })).toEqual({ ok: false, code: "TOO_MANY_CLIPS" });
    expect(applyQuota(long, { op: "reserve", principal: "a", neurons: 1, seconds: 900, now: NOON, id: "l" })).toEqual({ ok: true });
    expect(applyQuota(long, { op: "reserve", principal: "a", neurons: 1, seconds: 1, now: NOON, id: "l2" })).toEqual({ ok: false, code: "TOO_MANY_CLIPS" });
    // Tiny clips are capped by count too, so they cannot flood the quota itself.
    const tiny = emptyQuota();
    for (let i = 0; i < HOSTED_SPEECH_CLIPS_PER_HOUR; i++) applyQuota(tiny, { op: "reserve", principal: "a", neurons: 1, seconds: 1, now: NOON, id: `t${i}` });
    expect(applyQuota(tiny, { op: "reserve", principal: "a", neurons: 1, seconds: 1, now: NOON, id: "t-last" })).toEqual({ ok: false, code: "TOO_MANY_CLIPS" });
    // State saved before seconds were counted (bare timestamps) reads each entry as a full two-minute clip.
    const old = { day: "2026-11-30", neurons: 0, hours: { a: Array.from({ length: 7 }, () => NOON) }, holds: {} } as unknown as QuotaState;
    expect(applyQuota(old, { op: "reserve", principal: "a", neurons: 1, seconds: 61, now: NOON, id: "o" })).toEqual({ ok: false, code: "TOO_MANY_CLIPS" });
    expect(applyQuota(old, { op: "reserve", principal: "a", neurons: 1, seconds: 60, now: NOON, id: "o2" })).toEqual({ ok: true });
  });

  it("stops before the free daily allowance across instances: Nova-3 first, then Whisper only, then refuses until the next day", async () => {
    const shared = emptyQuota(), model = ai(async (name: string) => ok(name));
    const engines: string[] = [];
    for (let i = 0; i < 400; i++) {
      const answer = await call({ ai: model, quota: memoryQuota(shared), authenticate: async () => `p${i}` });
      engines.push(answer.status === 200 ? String(answer.body.engine) : String(answer.body.code));
    }
    expect(engines[0]).toBe("nova-3");
    expect(engines).toContain("whisper-large-v3-turbo");
    expect(engines.at(-1)).toBe("DAILY_ALLOWANCE_USED");
    expect(shared.neurons).toBeLessThanOrEqual(6_000);
    expect((await hostedSpeechStatus(practice, model, memoryQuota(shared), "fresh", Date.UTC(2026, 10, 30, 23))).body.available).toBe(false);
    expect((await hostedSpeechStatus(practice, model, memoryQuota(shared), "fresh", Date.UTC(2026, 11, 1, 0, 1))).body.available).toBe(true);
  });

  it("charges the length the model heard when it is longer than the reading", async () => {
    const state = emptyQuota();
    await call({ ai: ai(async () => nova("words", 60)), state });
    expect(state.neurons).toBe(Math.ceil(472.73 * 60 / 60));
  });

  it("charges a clip as at least as long as its size could last at the highest accepted bitrate", async () => {
    // The real 6.2 s clip padded with a 400,000-byte EBML Void: its frames still read 6.2 s, its size says more.
    const padded = new Uint8Array(clip.byteLength + 9 + 400_000);
    padded.set(clip);
    padded.set([0xec, 0x01, 0, 0, 0, 0, 0x06, 0x1a, 0x80], clip.byteLength);
    const state = emptyQuota();
    const answer = await call({ ai: ai(async () => nova("words", 6)), state, readBody: body(padded), contentLength: String(padded.byteLength) });
    expect(answer.status).toBe(200);
    const sizeSeconds = Math.ceil(padded.byteLength * 120 / (640 * 1024));
    expect(sizeSeconds).toBeGreaterThan(60);
    expect(state.neurons).toBe(Math.ceil(472.73 * sizeSeconds / 60));
  });

  it("status says unavailable without the binding, the quota or a verified session, and not found unless opted in", async () => {
    const run = { run: async () => ({}) };
    expect((await hostedSpeechStatus(practice, null, memoryQuota(), "p")).body).toMatchObject({ available: false });
    expect((await hostedSpeechStatus(practice, run, null, "p")).body).toMatchObject({ available: false });
    expect((await hostedSpeechStatus(practice, run, memoryQuota(), null)).body).toMatchObject({ available: false });
    expect((await hostedSpeechStatus({ JOBGUARD_ENV: "synthetic_demo" }, run, memoryQuota(), "p")).status).toBe(404);
    expect((await hostedSpeechStatus(practice, run, memoryQuota(), "p")).body).toEqual({ available: true, maxSeconds: 120, maxBytes: HOSTED_SPEECH_MAX_BYTES });
  });
});

describe("shared quota core", () => {
  it("reserve, extend, settle and release keep the day total exact and refuse bad input", () => {
    const state = emptyQuota();
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 100, seconds: 1, now: NOON, id: "1" })).toEqual({ ok: true });
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 100, seconds: 1, now: NOON, id: "1" })).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(applyQuota(state, { op: "extend", id: "1", neurons: 50, now: NOON })).toEqual({ ok: true });
    expect(state.neurons).toBe(150);
    expect(applyQuota(state, { op: "settle", id: "1", neurons: 70, now: NOON })).toEqual({ ok: true });
    expect(state.neurons).toBe(70);
    expect(state.holds).toEqual({}); // a settled clip leaves no hold behind
    expect(applyQuota(state, { op: "release", id: "1", now: NOON })).toEqual({ ok: false, code: "UNKNOWN_HOLD" });
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 30, seconds: 1, now: NOON, id: "1b" })).toEqual({ ok: true });
    expect(applyQuota(state, { op: "release", id: "1b", now: NOON })).toEqual({ ok: true });
    expect(state).toMatchObject({ neurons: 70, hours: { a: [{ at: NOON, seconds: 1 }] }, holds: {} });
    expect(applyQuota(state, { op: "settle", id: "nope", neurons: 1, now: NOON })).toEqual({ ok: false, code: "UNKNOWN_HOLD" });
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 6_001, seconds: 1, now: NOON, id: "2" })).toEqual({ ok: false, code: "DAILY_ALLOWANCE_USED" });
    expect(applyQuota(state, { op: "reserve", principal: "", neurons: 1, seconds: 1, now: NOON, id: "3" })).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: -1, seconds: 1, now: NOON, id: "4" })).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(applyQuota(state, { op: "nonsense" } as never)).toEqual({ ok: false, code: "BAD_REQUEST" });
  });

  it("HS-05: a release removes its own hour entry, even beside another reserved in the same millisecond", () => {
    const state = emptyQuota();
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 10, seconds: 100, now: NOON, id: "long" })).toEqual({ ok: true });
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 10, seconds: 5, now: NOON, id: "short" })).toEqual({ ok: true });
    expect(applyQuota(state, { op: "release", id: "long", now: NOON })).toEqual({ ok: true });
    expect(state.hours.a).toEqual([{ at: NOON, seconds: 5, id: "short" }]);
    // An entry saved before HS-05 has no id: its hold still releases it by timestamp.
    const old = { day: state.day, neurons: 10, hours: { b: [{ at: NOON, seconds: 30 }, { at: NOON, seconds: 60, id: "other" }] }, holds: { legacy: { principal: "b", at: NOON, neurons: 10 } } };
    expect(applyQuota(old, { op: "release", id: "legacy", now: NOON })).toEqual({ ok: true });
    expect(old.hours.b).toEqual([{ at: NOON, seconds: 60, id: "other" }]);
  });

  it("carries in-flight clips and the last hour over midnight, and drops abandoned holds", () => {
    const state = emptyQuota();
    const late = Date.UTC(2026, 10, 30, 23, 59);
    const early = Date.UTC(2026, 11, 1, 0, 1);
    for (let i = 0; i < 20; i++) expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 10, seconds: 45, now: late, id: `m${i}` })).toEqual({ ok: true });
    for (let i = 1; i < 20; i++) applyQuota(state, { op: "settle", id: `m${i}`, neurons: 10, now: late });
    applyQuota(state, { op: "reserve", principal: "b", neurons: 500, seconds: 1, now: late - 11 * 60_000, id: "stale" });
    // After midnight: the in-flight clip's 10 Neurons carry over, the stale hold does not, and "a" still has no audio seconds left this hour (20 × 45 s = 900 s).
    expect(applyQuota(state, { op: "reserve", principal: "a", neurons: 10, seconds: 1, now: early, id: "next" })).toEqual({ ok: false, code: "TOO_MANY_CLIPS" });
    expect(state.day).toBe("2026-12-01");
    expect(state.neurons).toBe(10);
    expect(Object.keys(state.holds)).toEqual(["m0"]);
    expect(applyQuota(state, { op: "settle", id: "m0", neurons: 25, now: early })).toEqual({ ok: true });
    expect(state.neurons).toBe(25);
  });
});
