import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_SPEECH_CLIPS_PER_HOUR, HOSTED_SPEECH_MAX_BYTES, NOVA3_MODEL, WHISPER_MODEL, hostedSpeechStatus, resetHostedSpeechUsage, sniffAudio, transcribeClip, type AiBinding, type ReadLimited } from "./hosted-speech-server";

const practice = { JOBGUARD_ENV: "synthetic_demo", JOBGUARD_HOSTED_SPEECH: "workers-ai" };
const webm = (size = 8_000) => { const bytes = new Uint8Array(size).fill(7); bytes.set([0x1a, 0x45, 0xdf, 0xa3]); return bytes; };
const clip = webm();
const mp4 = (size: number) => { const bytes = new Uint8Array(size).fill(7); bytes.set(new TextEncoder().encode("\0\0\0\x20ftyp")); return bytes; };
const body = (bytes: Uint8Array): ReadLimited => async max => bytes.byteLength > max ? "too_large" : bytes.slice();
const nova = (text: string, end = 3) => ({ results: { channels: [{ alternatives: [{ transcript: text, confidence: 0.9, words: [{ word: "x", start: 0, end }] }] }] } });
const NOON = Date.UTC(2026, 10, 30, 12);
function call(overrides: Partial<Parameters<typeof transcribeClip>[0]> = {}) {
  return transcribeClip({
    env: practice, ai: null, checkedOrigin: true, contentType: "audio/webm;codecs=opus", declaredSeconds: "20",
    contentLength: String(clip.byteLength), search: "", authenticate: async () => "principal-1", readBody: body(clip), now: NOON, ...overrides,
  });
}
const ai = (run: AiBinding["run"]) => ({ run: vi.fn(run) });
const ok = (name: string) => name === NOVA3_MODEL ? nova("words") : { text: "words" };

beforeEach(() => resetHostedSpeechUsage());
afterEach(() => vi.restoreAllMocks());

describe("hosted speech route rules", () => {
  it("refuses unless opted in, cross-origin, bad requests, unauthenticated sessions, and wrong or oversize audio, before any model call", async () => {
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
      [{ authenticate: async () => unauthenticated }, 401, "UNAUTHENTICATED"],
      // No declared length: the streamed read stops at the cap.
      [{ contentLength: null, readBody: body(webm(HOSTED_SPEECH_MAX_BYTES + 1)) }, 413, "CLIP_TOO_LARGE"],
      // Size implies more than 120 seconds even though the browser said 10.
      [{ declaredSeconds: "10", contentType: "audio/mp4", contentLength: null, readBody: body(mp4(16_000 * 121)) }, 413, "CLIP_TOO_LONG"],
      [{ readBody: body(new Uint8Array(0)) }, 400, "INVALID_CLIP"],
      // Bytes that are not the declared container.
      [{ readBody: body(new Uint8Array(8_000).fill(1)) }, 415, "UNSUPPORTED_AUDIO"],
      [{ contentType: "audio/ogg" }, 415, "UNSUPPORTED_AUDIO"],
      [{ cancelled: () => true }, 499, "CANCELLED"],
    ] as const) {
      const answer = await call({ ai: model, ...overrides });
      expect(answer).toEqual({ status, body: { code, fallback: true } });
    }
    expect(model.run).not.toHaveBeenCalled();
    // Refusals after the reservation give the hourly slots back.
    for (let i = 0; i < HOSTED_SPEECH_CLIPS_PER_HOUR; i++) expect((await call({ ai: model, declaredSeconds: "1" })).status).toBe(200);
  });

  it("does not read the body or reserve usage when the session is not authenticated", async () => {
    const readBody = vi.fn(body(clip));
    await call({ ai: ai(async () => nova("x")), authenticate: async () => ({ status: 401, body: { code: "UNAUTHENTICATED", fallback: true } }), readBody });
    expect(readBody).not.toHaveBeenCalled();
  });

  it("recognises the containers MediaRecorder produces", () => {
    expect(sniffAudio(webm())).toBe("audio/webm");
    expect(sniffAudio(new TextEncoder().encode("OggS\0\0\0\0"))).toBe("audio/ogg");
    expect(sniffAudio(new TextEncoder().encode("\0\0\0\x20ftypM4A "))).toBe("audio/mp4");
    expect(sniffAudio(new TextEncoder().encode("RIFF....WAVE"))).toBeNull();
  });

  it("uses Nova-3 with UK English and keeps its punctuation and numbers as returned", async () => {
    const model = ai(async () => nova(" Kitchen. Fit new worktop, £600. "));
    const answer = await call({ ai: model });
    expect(answer).toEqual({ status: 200, body: { text: "Kitchen. Fit new worktop, £600.", engine: "nova-3" } });
    expect(model.run).toHaveBeenCalledTimes(1);
    const [name, input] = model.run.mock.calls[0]!;
    expect(name).toBe(NOVA3_MODEL);
    expect(input).toMatchObject({ language: "en-GB", smart_format: true, punctuate: true, numerals: true, audio: { contentType: "audio/webm" } });
  });

  it("a Nova-3 call past the deadline is not followed by a second model call on the same clip", async () => {
    const model = ai(async (name: string) => name === NOVA3_MODEL ? new Promise(() => {}) : { text: "w" });
    expect(await call({ ai: model, deadlineMs: 20 })).toEqual({ status: 504, body: { code: "SPEECH_TIMED_OUT", fallback: true } });
    expect(model.run).toHaveBeenCalledTimes(1);
  });

  it("caps Opus clips near two minutes at 32 kbit/s, and offers no recording to a session with no clips left this hour", async () => {
    expect(await call({ ai: ai(async () => nova("x")), contentLength: null, declaredSeconds: "100", readBody: body(webm(700 * 1024)) })).toEqual({ status: 413, body: { code: "CLIP_TOO_LARGE", fallback: true } });
    const model = ai(async (name: string) => ok(name));
    for (let i = 0; i < HOSTED_SPEECH_CLIPS_PER_HOUR; i++) await call({ ai: model, declaredSeconds: "1" });
    expect(hostedSpeechStatus(practice, model, "principal-1", NOON).body.available).toBe(false);
    expect(hostedSpeechStatus(practice, model, "principal-2", NOON).body.available).toBe(true);
  });

  it("falls back to Whisper turbo when Nova-3 refuses or answers in another shape", async () => {
    for (const first of [async () => { throw new Error("language not supported"); }, async () => ({ unexpected: true })]) {
      resetHostedSpeechUsage();
      const model = ai(async (name: string) => name === NOVA3_MODEL ? first() : { text: "Bathroom, new suite supply and fit, 85 pounds each." });
      const answer = await call({ ai: model, deadlineMs: 20 });
      expect(answer).toEqual({ status: 200, body: { text: "Bathroom, new suite supply and fit, 85 pounds each.", engine: "whisper-large-v3-turbo" } });
      const [name, input] = model.run.mock.calls[1]!;
      expect(name).toBe(WHISPER_MODEL);
      expect(input).toMatchObject({ language: "en", vad_filter: true, audio: btoa(String.fromCharCode(...clip)) });
      expect(String((input as { initial_prompt: string }).initial_prompt)).toContain("pounds");
    }
  });

  it("does not send the clip to Whisper after the person cancelled", async () => {
    let aborted = false;
    const model = ai(async (name: string) => { if (name === NOVA3_MODEL) { aborted = true; throw new Error("x"); } return { text: "w" }; });
    expect(await call({ ai: model, cancelled: () => aborted })).toEqual({ status: 499, body: { code: "CANCELLED", fallback: true } });
    expect(model.run).toHaveBeenCalledTimes(1);
  });

  it("a model failure returns the fallback signal and logs nothing from the clip", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    const answer = await call({ ai: ai(async () => { throw new Error("boom"); }) });
    expect(answer).toEqual({ status: 502, body: { code: "SPEECH_FAILED", fallback: true } });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(await call({ ai: null })).toEqual({ status: 503, body: { code: "SPEECH_UNAVAILABLE", fallback: true } });
  });

  it("limits each verified session to the hourly clip count, also for overlapping uploads", async () => {
    const model = ai(async (name: string) => ok(name));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow: ReadLimited = async max => { await gate; return body(clip)(max); };
    const overlapping = Array.from({ length: HOSTED_SPEECH_CLIPS_PER_HOUR + 3 }, () => call({ ai: model, declaredSeconds: "1", readBody: slow }));
    release();
    const statuses = (await Promise.all(overlapping)).map(answer => answer.status);
    expect(statuses.filter(status => status === 200)).toHaveLength(HOSTED_SPEECH_CLIPS_PER_HOUR);
    expect(statuses.filter(status => status === 429)).toHaveLength(3);
    expect((await call({ ai: model, declaredSeconds: "1", authenticate: async () => "principal-2" })).status).toBe(200);
    expect((await call({ ai: model, declaredSeconds: "1", now: NOON + 3_660_000 })).status).toBe(200);
  });

  it("stops before the free daily allowance: Nova-3 first, then Whisper only, then refuses until the next day", async () => {
    const model = ai(async (name: string) => ok(name));
    const engines: string[] = [];
    for (let i = 0; i < 200; i++) {
      const answer = await call({ ai: model, declaredSeconds: "120", authenticate: async () => `p${i}` });
      engines.push(answer.status === 200 ? String(answer.body.engine) : String(answer.body.code));
    }
    expect(engines[0]).toBe("nova-3");
    expect(engines).toContain("whisper-large-v3-turbo");
    expect(engines.at(-1)).toBe("DAILY_ALLOWANCE_USED");
    const novaClips = engines.filter(e => e === "nova-3").length, whisperClips = engines.filter(e => e === "whisper-large-v3-turbo").length;
    expect(novaClips * Math.ceil(472.73 * 2) + whisperClips * Math.ceil(46.63 * 2)).toBeLessThan(10_000);
    expect(hostedSpeechStatus(practice, model, "fresh", Date.UTC(2026, 10, 30, 23)).body.available).toBe(false);
    expect(hostedSpeechStatus(practice, model, "fresh", Date.UTC(2026, 11, 1, 0, 1)).body.available).toBe(true);
    expect((await call({ ai: model, declaredSeconds: "120", authenticate: async () => "next", now: Date.UTC(2026, 11, 1, 0, 2) })).body.engine).toBe("nova-3");
  });

  it("charges the length the model heard when it is longer than the browser said", async () => {
    // Each clip claims 1 second but Nova-3 heard 120: the allowance runs out after about 6 clips, not about 760.
    const model = ai(async (name: string) => name === NOVA3_MODEL ? nova("words", 120) : { text: "w", transcription_info: { duration: 120 } });
    let novaClips = 0;
    for (let i = 0; i < 20; i++) if ((await call({ ai: model, declaredSeconds: "1", authenticate: async () => `p${i}` })).body.engine === "nova-3") novaClips++;
    expect(novaClips).toBeLessThanOrEqual(7);
  });

  it("status says unavailable without the binding, and not found unless the deployment opted in", () => {
    expect(hostedSpeechStatus(practice, null, "p").body).toMatchObject({ available: false });
    expect(hostedSpeechStatus(practice, { run: async () => ({}) }, null).body).toMatchObject({ available: false });
    expect(hostedSpeechStatus({ JOBGUARD_ENV: "synthetic_demo" }, { run: async () => ({}) }, "p").status).toBe(404);
    expect(hostedSpeechStatus({ JOBGUARD_ENV: "production", JOBGUARD_HOSTED_SPEECH: "workers-ai" }, { run: async () => ({}) }, "p").status).toBe(404);
    expect(hostedSpeechStatus(practice, { run: async () => ({}) }, "p").body).toEqual({ available: true, maxSeconds: 120, maxBytes: HOSTED_SPEECH_MAX_BYTES });
  });
});
