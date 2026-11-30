import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_SPEECH_CLIPS_PER_HOUR, HOSTED_SPEECH_MAX_BYTES, NOVA3_MODEL, WHISPER_MODEL, hostedSpeechStatus, resetHostedSpeechUsage, transcribeClip, type AiBinding } from "./hosted-speech-server";

const practice = { JOBGUARD_ENV: "synthetic_demo" };
const clip = new Uint8Array(8_000).fill(7);
const nova = (text: string) => ({ results: { channels: [{ alternatives: [{ transcript: text, confidence: 0.9 }] }] } });
function call(overrides: Partial<Parameters<typeof transcribeClip>[0]> = {}) {
  return transcribeClip({
    env: practice, ai: null, checkedOrigin: true, contentType: "audio/webm;codecs=opus", declaredSeconds: "20",
    contentLength: String(clip.byteLength), search: "", sessionKey: "s1", readBody: async () => clip.slice().buffer, now: Date.UTC(2026, 10, 30, 12), ...overrides,
  });
}
const ai = (run: AiBinding["run"]) => ({ run: vi.fn(run) });

beforeEach(() => resetHostedSpeechUsage());
afterEach(() => vi.restoreAllMocks());

describe("hosted speech route rules", () => {
  it("refuses outside practice, cross-origin, a query string, other content types, over-long and oversize clips, before any model call", async () => {
    const model = ai(async () => nova("x"));
    for (const [overrides, status, code] of [
      [{ env: { JOBGUARD_ENV: "production" } }, 404, "NOT_AVAILABLE"],
      [{ env: {} }, 404, "NOT_AVAILABLE"],
      [{ checkedOrigin: false }, 403, "FORBIDDEN"],
      [{ search: "?x=1" }, 400, "INVALID_CLIP"],
      [{ contentType: "text/plain" }, 415, "UNSUPPORTED_AUDIO"],
      [{ contentType: null }, 415, "UNSUPPORTED_AUDIO"],
      [{ declaredSeconds: null }, 400, "INVALID_CLIP"],
      [{ declaredSeconds: "121" }, 413, "CLIP_TOO_LONG"],
      [{ contentLength: String(HOSTED_SPEECH_MAX_BYTES + 1) }, 413, "CLIP_TOO_LARGE"],
      [{ contentLength: null, readBody: async () => new ArrayBuffer(HOSTED_SPEECH_MAX_BYTES + 1) }, 413, "CLIP_TOO_LARGE"],
      // Size implies more than 120 seconds even though the browser said 10.
      [{ declaredSeconds: "10", contentLength: null, readBody: async () => new ArrayBuffer(16_000 * 121) }, 413, "CLIP_TOO_LONG"],
      [{ readBody: async () => new ArrayBuffer(0) }, 400, "INVALID_CLIP"],
    ] as const) {
      const answer = await call({ ai: model, ...overrides });
      expect(answer).toEqual({ status, body: { code, fallback: true } });
    }
    expect(model.run).not.toHaveBeenCalled();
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

  it("falls back to Whisper turbo when Nova-3 refuses or answers in another shape", async () => {
    for (const first of [async () => { throw new Error("language not supported"); }, async () => ({ unexpected: true })]) {
      resetHostedSpeechUsage();
      const model = ai(async (name: string) => name === NOVA3_MODEL ? first() : { text: "Bathroom, new suite supply and fit, 85 pounds each." });
      const answer = await call({ ai: model });
      expect(answer).toEqual({ status: 200, body: { text: "Bathroom, new suite supply and fit, 85 pounds each.", engine: "whisper-large-v3-turbo" } });
      const [name, input] = model.run.mock.calls[1]!;
      expect(name).toBe(WHISPER_MODEL);
      expect(input).toMatchObject({ language: "en", vad_filter: true, audio: btoa(String.fromCharCode(...clip)) });
      expect(String((input as { initial_prompt: string }).initial_prompt)).toContain("pounds");
    }
  });

  it("a model failure returns the fallback signal and logs nothing from the clip", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    const answer = await call({ ai: ai(async () => { throw new Error("boom"); }) });
    expect(answer).toEqual({ status: 502, body: { code: "SPEECH_FAILED", fallback: true } });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(await call({ ai: null })).toEqual({ status: 503, body: { code: "SPEECH_UNAVAILABLE", fallback: true } });
  });

  it("limits each browser session to the hourly clip count, and other sessions are unaffected", async () => {
    const model = ai(async (name: string) => name === NOVA3_MODEL ? nova("words") : { text: "words" });
    for (let i = 0; i < HOSTED_SPEECH_CLIPS_PER_HOUR; i++) expect((await call({ ai: model, declaredSeconds: "1" })).status).toBe(200);
    expect(await call({ ai: model, declaredSeconds: "1" })).toEqual({ status: 429, body: { code: "TOO_MANY_CLIPS", fallback: true } });
    expect((await call({ ai: model, declaredSeconds: "1", sessionKey: "s2" })).status).toBe(200);
    expect((await call({ ai: model, declaredSeconds: "1", now: Date.UTC(2026, 10, 30, 13, 1) })).status).toBe(200);
  });

  it("stops before the free daily allowance: Nova-3 first, then Whisper only, then refuses until the next day", async () => {
    const model = ai(async (name: string) => name === NOVA3_MODEL ? nova("n") : { text: "w" });
    const engines: string[] = [];
    for (let i = 0; i < 200; i++) {
      const answer = await call({ ai: model, declaredSeconds: "120", sessionKey: `s${i}` });
      engines.push(answer.status === 200 ? String(answer.body.engine) : String(answer.body.code));
    }
    expect(engines[0]).toBe("nova-3");
    expect(engines).toContain("whisper-large-v3-turbo");
    expect(engines.at(-1)).toBe("DAILY_ALLOWANCE_USED");
    // Total estimated use stays under Cloudflare's 10,000 free Neurons.
    const novaClips = engines.filter(e => e === "nova-3").length, whisperClips = engines.filter(e => e === "whisper-large-v3-turbo").length;
    expect(novaClips * Math.ceil(472.73 * 2) + whisperClips * Math.ceil(46.63 * 2)).toBeLessThan(10_000);
    expect(hostedSpeechStatus(practice, model, Date.UTC(2026, 10, 30, 23)).body.available).toBe(false);
    expect(hostedSpeechStatus(practice, model, Date.UTC(2026, 11, 1, 0, 1)).body.available).toBe(true);
    expect((await call({ ai: model, declaredSeconds: "120", sessionKey: "next", now: Date.UTC(2026, 11, 1, 0, 2) })).body.engine).toBe("nova-3");
  });

  it("status says unavailable without the binding or outside practice", () => {
    expect(hostedSpeechStatus(practice, null).body).toMatchObject({ available: false });
    expect(hostedSpeechStatus({ JOBGUARD_ENV: "production" }, { run: async () => ({}) }).status).toBe(404);
    expect(hostedSpeechStatus(practice, { run: async () => ({}) }).body).toEqual({ available: true, maxSeconds: 120, maxBytes: HOSTED_SPEECH_MAX_BYTES });
  });
});
