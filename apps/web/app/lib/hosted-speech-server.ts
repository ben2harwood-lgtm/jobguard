// Hosted speech-to-text for the practice spoken quote (V2-SQ-P).
// One recorded clip in, `{ text }` out, through the Cloudflare Workers AI binding on the account the preview already uses.
// Off unless the deployment opts in with JOBGUARD_HOSTED_SPEECH=workers-ai, and only in synthetic_demo (practice data).
// The clip is held in memory for the one model call only: it is never written to the database, logs, storage or a cache.
// Spending guard: Workers AI gives 10,000 Neurons a day free. This module reserves its own estimate before any model call
// and refuses past its ceiling, so the screen falls back to on-device voice. The estimate is per Worker instance; the hard
// backstop is the account staying on Workers Free, where Workers AI stops at the free allowance instead of billing.

export const HOSTED_SPEECH_FLAG = "workers-ai";
export const HOSTED_SPEECH_MAX_BYTES = 2 * 1024 * 1024;
// Opus clips are recorded at 32 kbit/s, so two minutes is about 480 KB; only Safari's AAC (mp4) needs the larger cap.
const MAX_BYTES_BY_TYPE: Record<string, number> = { "audio/webm": 640 * 1024, "audio/ogg": 640 * 1024, "audio/mp4": HOSTED_SPEECH_MAX_BYTES };
export const HOSTED_SPEECH_MAX_SECONDS = 120;
export const HOSTED_SPEECH_CLIPS_PER_HOUR = 20;
/** Our own daily ceiling, below the 10,000 free Neurons. */
export const HOSTED_SPEECH_DAILY_NEURONS = 6_000;
/** A model call that takes longer than this is abandoned. */
export const HOSTED_SPEECH_MODEL_DEADLINE_MS = 25_000;
export const NOVA3_MODEL = "@cf/deepgram/nova-3";
export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
// Cloudflare's published rates (read 30 Nov 2026): Neurons per audio minute.
const NEURONS_PER_MINUTE = { [NOVA3_MODEL]: 472.73, [WHISPER_MODEL]: 46.63 } as const;
// The browser records Opus at 32 kbit/s and Safari AAC at up to 128 kbit/s; a clip cannot be shorter than its size implies at 128.
const MAX_BYTES_PER_SECOND = 16_000;
// Only what MediaRecorder produces, and the bytes must agree with the declared type.
const ALLOWED_TYPES = new Set(["audio/webm", "audio/ogg", "audio/mp4"]);
const TRADE_TERMS = ["worktop", "sockets", "skirting", "architrave", "plasterboard", "consumer unit", "first fix", "second fix", "make good", "supply and fit", "splashback", "coving", "screed", "tiling"];
const WHISPER_PROMPT = `A UK builder describing a job room by room, with prices in pounds. Words: ${TRADE_TERMS.join(", ")}, pounds, per square metre.`;

export type SpeechModel = keyof typeof NEURONS_PER_MINUTE;
export type AiBinding = { run(model: string, input: Record<string, unknown>): Promise<unknown> };
export type SpeechEnv = Record<string, string | undefined>;
export type SpeechAnswer = { status: number; body: Record<string, unknown> };
export type ReadLimited = (maxBytes: number) => Promise<Uint8Array | "too_large">;

type Usage = { day: string; neurons: number; sessions: Map<string, number[]> };
const usage: Usage = { day: "", neurons: 0, sessions: new Map() };
/** Tests only: start a fresh day of usage. */
export function resetHostedSpeechUsage(): void { usage.day = ""; usage.neurons = 0; usage.sessions.clear(); }

function today(now: number): string { return new Date(now).toISOString().slice(0, 10); }
function rollDay(now: number): void { const day = today(now); if (usage.day !== day) { usage.day = day; usage.neurons = 0; usage.sessions.clear(); } }
const cost = (model: SpeechModel, seconds: number) => Math.ceil(NEURONS_PER_MINUTE[model] * seconds / 60);
const fits = (extra: number) => usage.neurons + extra <= HOSTED_SPEECH_DAILY_NEURONS;

const unavailable = (status: number, code: string): SpeechAnswer => ({ status, body: { code, fallback: true } });
export const hostedSpeechEnabled = (env: SpeechEnv) => env.JOBGUARD_ENV === "synthetic_demo" && env.JOBGUARD_HOSTED_SPEECH === HOSTED_SPEECH_FLAG;

/** Whether the screen should record for this verified session now (no model call). `principal` is null when unverified. */
export function hostedSpeechStatus(env: SpeechEnv, ai: AiBinding | null, principal: string | null, now = Date.now()): SpeechAnswer {
  if (!hostedSpeechEnabled(env)) return unavailable(404, "NOT_AVAILABLE");
  rollDay(now);
  const used = principal === null ? HOSTED_SPEECH_CLIPS_PER_HOUR : (usage.sessions.get(principal) ?? []).filter(at => now - at < 3_600_000).length;
  const available = ai !== null && used < HOSTED_SPEECH_CLIPS_PER_HOUR && fits(cost(WHISPER_MODEL, HOSTED_SPEECH_MAX_SECONDS));
  return { status: 200, body: { available, maxSeconds: HOSTED_SPEECH_MAX_SECONDS, maxBytes: HOSTED_SPEECH_MAX_BYTES } };
}

function baseType(contentType: string | null): string { return (contentType ?? "").split(";")[0]!.trim().toLowerCase(); }
const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
/** The container the bytes really are, from their first bytes. */
export function sniffAudio(bytes: Uint8Array): "audio/webm" | "audio/ogg" | "audio/mp4" | null {
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "audio/webm";
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === "OggS") return "audio/ogg";
  if (bytes.length >= 8 && ascii(bytes, 4, 8) === "ftyp") return "audio/mp4";
  return null;
}

type NovaResult = { results?: { channels?: { alternatives?: { transcript?: unknown; words?: { end?: unknown }[] }[] }[] } };
function novaText(result: unknown): { text: string; seconds: number } | null {
  const alternative = (result as NovaResult | null)?.results?.channels?.[0]?.alternatives?.[0];
  if (typeof alternative?.transcript !== "string") return null;
  const end = alternative.words?.at(-1)?.end;
  return { text: alternative.transcript, seconds: typeof end === "number" && Number.isFinite(end) ? end : 0 };
}
function whisperText(result: unknown): { text: string; seconds: number } | null {
  const value = result as { text?: unknown; transcription_info?: { duration?: unknown } } | null;
  if (typeof value?.text !== "string") return null;
  const duration = value.transcription_info?.duration;
  return { text: value.text, seconds: typeof duration === "number" && Number.isFinite(duration) ? duration : 0 };
}
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("deadline")), ms); })]).finally(() => clearTimeout(timer));
}

/**
 * Turn one clip into words. Cheap refusals first; then the practice session is authenticated (its verified key is the
 * hourly quota key); then usage is reserved synchronously before the body is read, so overlapping uploads cannot
 * both pass the same count.
 */
export async function transcribeClip(input: {
  env: SpeechEnv; ai: AiBinding | null; checkedOrigin: boolean; contentType: string | null; declaredSeconds: string | null;
  contentLength: string | null; search: string; authenticate: () => Promise<string | SpeechAnswer>; readBody: ReadLimited;
  cancelled?: () => boolean; now?: number; deadlineMs?: number;
}): Promise<SpeechAnswer> {
  const now = input.now ?? Date.now(), cancelled = input.cancelled ?? (() => false), deadline = input.deadlineMs ?? HOSTED_SPEECH_MODEL_DEADLINE_MS;
  if (!hostedSpeechEnabled(input.env)) return unavailable(404, "NOT_AVAILABLE");
  if (!input.checkedOrigin) return unavailable(403, "FORBIDDEN");
  if (input.search) return unavailable(400, "INVALID_CLIP");
  const type = baseType(input.contentType);
  if (!ALLOWED_TYPES.has(type)) return unavailable(415, "UNSUPPORTED_AUDIO");
  const declared = Number(input.declaredSeconds);
  if (!Number.isFinite(declared) || declared <= 0) return unavailable(400, "INVALID_CLIP");
  if (declared > HOSTED_SPEECH_MAX_SECONDS) return unavailable(413, "CLIP_TOO_LONG");
  const length = input.contentLength === null ? null : Number(input.contentLength);
  if (length !== null && (!Number.isFinite(length) || length > HOSTED_SPEECH_MAX_BYTES)) return unavailable(413, "CLIP_TOO_LARGE");
  if (!input.ai) return unavailable(503, "SPEECH_UNAVAILABLE");
  const principal = await input.authenticate();
  if (typeof principal !== "string") return principal;

  // Reserve synchronously (no await between the checks and the increments).
  rollDay(now);
  const hour = (usage.sessions.get(principal) ?? []).filter(at => now - at < 3_600_000);
  if (hour.length >= HOSTED_SPEECH_CLIPS_PER_HOUR) return unavailable(429, "TOO_MANY_CLIPS");
  let reserved = cost(NOVA3_MODEL, Math.ceil(declared));
  if (!fits(reserved)) { reserved = cost(WHISPER_MODEL, Math.ceil(declared)); if (!fits(reserved)) return unavailable(429, "DAILY_ALLOWANCE_USED"); }
  hour.push(now); usage.sessions.set(principal, hour); usage.neurons += reserved;
  const day = usage.day;
  const settle = (spent: number) => { if (usage.day === day) usage.neurons += spent - reserved; reserved = spent; };
  const refuse = (answer: SpeechAnswer) => { settle(0); const list = usage.sessions.get(principal); const at = list?.lastIndexOf(now) ?? -1; if (at >= 0) list!.splice(at, 1); return answer; };

  let bytes: Uint8Array | "too_large";
  try { bytes = await input.readBody(HOSTED_SPEECH_MAX_BYTES); } catch { return refuse(unavailable(400, "INVALID_CLIP")); }
  if (bytes === "too_large") return refuse(unavailable(413, "CLIP_TOO_LARGE"));
  if (bytes.byteLength === 0) return refuse(unavailable(400, "INVALID_CLIP"));
  if (sniffAudio(bytes) !== type) return refuse(unavailable(415, "UNSUPPORTED_AUDIO"));
  if (bytes.byteLength > MAX_BYTES_BY_TYPE[type]!) return refuse(unavailable(413, "CLIP_TOO_LARGE"));
  // Charge the longer of what the browser says and what the size implies; never under one second.
  const seconds = Math.max(1, Math.ceil(declared), Math.ceil(bytes.byteLength / MAX_BYTES_PER_SECOND));
  if (seconds > HOSTED_SPEECH_MAX_SECONDS) return refuse(unavailable(413, "CLIP_TOO_LONG"));
  if (cancelled()) return refuse(unavailable(499, "CANCELLED"));
  // After a call, charge the length the model heard if that is longer than the estimate.
  const charge = (model: SpeechModel, heard: number) => cost(model, Math.max(seconds, Math.ceil(heard)));

  // Nova-3 first (better on accents and trade words); Whisper turbo if Nova-3 refuses, answers in another shape,
  // runs past the deadline, or the allowance left is short.
  let spent = 0, timedOut = false;
  if (usage.neurons - reserved + cost(NOVA3_MODEL, seconds) <= HOSTED_SPEECH_DAILY_NEURONS) {
    settle(cost(NOVA3_MODEL, seconds));
    try {
      const heard = novaText(await withDeadline(input.ai.run(NOVA3_MODEL, {
        audio: { body: new Blob([bytes as Uint8Array<ArrayBuffer>], { type }).stream(), contentType: type },
        // keyterm is one string in the published schema; several terms are not confirmed, so trade words go to Whisper's prompt only.
        language: "en-GB", smart_format: true, punctuate: true, numerals: true,
      }), deadline));
      if (heard !== null && heard.text.trim()) { settle(charge(NOVA3_MODEL, heard.seconds)); return { status: 200, body: { text: heard.text.trim(), engine: "nova-3" } }; }
    } catch (error) { timedOut = (error as Error | null)?.message === "deadline"; /* nothing from the clip or the error is logged */ }
    spent = reserved;
  }
  // A Nova-3 call past the deadline may still be running: never send the same clip to a second model alongside it.
  if (timedOut) { settle(spent); return unavailable(504, "SPEECH_TIMED_OUT"); }
  if (cancelled()) { settle(spent); return unavailable(499, "CANCELLED"); }
  if (usage.neurons - reserved + spent + cost(WHISPER_MODEL, seconds) > HOSTED_SPEECH_DAILY_NEURONS) { settle(spent); return unavailable(429, "DAILY_ALLOWANCE_USED"); }
  settle(spent + cost(WHISPER_MODEL, seconds));
  try {
    const heard = whisperText(await withDeadline(input.ai.run(WHISPER_MODEL, { audio: base64(bytes), language: "en", initial_prompt: WHISPER_PROMPT, vad_filter: true }), deadline));
    if (heard === null) return unavailable(502, "SPEECH_FAILED");
    settle(spent + charge(WHISPER_MODEL, heard.seconds));
    return { status: 200, body: { text: heard.text.trim(), engine: "whisper-large-v3-turbo" } };
  } catch { return unavailable(502, "SPEECH_FAILED"); }
}
