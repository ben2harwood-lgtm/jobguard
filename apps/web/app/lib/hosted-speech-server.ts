// Hosted speech-to-text for the practice spoken quote (V2-SQ-P).
// One recorded clip in, `{ text }` out, through the Cloudflare Workers AI binding on the account the preview already uses.
// The clip is held in memory for the one model call only: it is never written to the database, logs, storage or a cache.
// Spending guard: Workers AI gives 10,000 Neurons a day free; this module keeps its own estimate well under that and refuses
// past it, so the screen falls back to on-device voice instead of running up usage. Practice (synthetic_demo) only.

export const HOSTED_SPEECH_MAX_BYTES = 4 * 1024 * 1024;
export const HOSTED_SPEECH_MAX_SECONDS = 120;
export const HOSTED_SPEECH_CLIPS_PER_HOUR = 20;
/** Our own daily ceiling, below the 10,000 free Neurons, because the estimate is per Worker instance. */
export const HOSTED_SPEECH_DAILY_NEURONS = 6_000;
export const NOVA3_MODEL = "@cf/deepgram/nova-3";
export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
// Cloudflare's published rates (read 30 Nov 2026): Neurons per audio minute.
const NEURONS_PER_MINUTE = { [NOVA3_MODEL]: 472.73, [WHISPER_MODEL]: 46.63 } as const;
// Opus from MediaRecorder rarely exceeds 128 kbit/s, so a clip cannot be shorter than its size implies at that rate.
const MAX_BYTES_PER_SECOND = 16_000;
const ALLOWED_TYPES = new Set(["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/aac"]);
// Trade words people say on a job walk, to help the model hear them.
const TRADE_TERMS = ["worktop", "sockets", "skirting", "architrave", "plasterboard", "consumer unit", "first fix", "second fix", "make good", "supply and fit", "splashback", "coving", "screed", "tiling"];
const WHISPER_PROMPT = `A UK builder describing a job room by room, with prices in pounds. Words: ${TRADE_TERMS.join(", ")}, pounds, per square metre.`;

export type SpeechModel = keyof typeof NEURONS_PER_MINUTE;
export type AiBinding = { run(model: string, input: Record<string, unknown>): Promise<unknown> };
export type SpeechEnv = Record<string, string | undefined>;
export type SpeechAnswer = { status: number; body: Record<string, unknown> };

type Usage = { day: string; neurons: number; sessions: Map<string, number[]> };
const usage: Usage = { day: "", neurons: 0, sessions: new Map() };
/** Tests only: start a fresh day of usage. */
export function resetHostedSpeechUsage(): void { usage.day = ""; usage.neurons = 0; usage.sessions.clear(); }

function today(now: number): string { return new Date(now).toISOString().slice(0, 10); }
function rollDay(now: number): void { const day = today(now); if (usage.day !== day) { usage.day = day; usage.neurons = 0; usage.sessions.clear(); } }
const cost = (model: SpeechModel, seconds: number) => Math.ceil(NEURONS_PER_MINUTE[model] * seconds / 60);
const fits = (model: SpeechModel, seconds: number) => usage.neurons + cost(model, seconds) <= HOSTED_SPEECH_DAILY_NEURONS;

const unavailable = (status: number, code: string): SpeechAnswer => ({ status, body: { code, fallback: true } });

/** Whether the screen should record for the hosted service now (no model call). */
export function hostedSpeechStatus(env: SpeechEnv, ai: AiBinding | null, now = Date.now()): SpeechAnswer {
  if (env.JOBGUARD_ENV !== "synthetic_demo") return unavailable(404, "NOT_AVAILABLE");
  rollDay(now);
  const available = ai !== null && fits(WHISPER_MODEL, HOSTED_SPEECH_MAX_SECONDS);
  return { status: 200, body: { available, maxSeconds: HOSTED_SPEECH_MAX_SECONDS, maxBytes: HOSTED_SPEECH_MAX_BYTES } };
}

function baseType(contentType: string | null): string { return (contentType ?? "").split(";")[0]!.trim().toLowerCase(); }

function novaText(result: unknown): string | null {
  const channels = (result as { results?: { channels?: { alternatives?: { transcript?: unknown }[] }[] } } | null)?.results?.channels;
  const text = channels?.[0]?.alternatives?.[0]?.transcript;
  return typeof text === "string" ? text : null;
}
function whisperText(result: unknown): string | null {
  const text = (result as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : null;
}
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Turn one clip into words. `sessionKey` is an opaque per-browser key used only for the hourly limit, kept in memory.
 * `checkedOrigin` is the result of the shared same-origin gate.
 */
export async function transcribeClip(input: {
  env: SpeechEnv; ai: AiBinding | null; checkedOrigin: boolean; contentType: string | null; declaredSeconds: string | null;
  contentLength: string | null; search: string; sessionKey: string; readBody: () => Promise<ArrayBuffer>; now?: number;
}): Promise<SpeechAnswer> {
  const now = input.now ?? Date.now();
  if (input.env.JOBGUARD_ENV !== "synthetic_demo") return unavailable(404, "NOT_AVAILABLE");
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
  rollDay(now);
  const hour = (usage.sessions.get(input.sessionKey) ?? []).filter(at => now - at < 3_600_000);
  if (hour.length >= HOSTED_SPEECH_CLIPS_PER_HOUR) return unavailable(429, "TOO_MANY_CLIPS");

  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await input.readBody()); } catch { return unavailable(400, "INVALID_CLIP"); }
  if (bytes.byteLength === 0) return unavailable(400, "INVALID_CLIP");
  if (bytes.byteLength > HOSTED_SPEECH_MAX_BYTES) return unavailable(413, "CLIP_TOO_LARGE");
  // Charge whichever is longer: what the browser says, or what the size implies; never under one second.
  const seconds = Math.max(1, Math.ceil(declared), Math.ceil(bytes.byteLength / MAX_BYTES_PER_SECOND));
  if (seconds > HOSTED_SPEECH_MAX_SECONDS) return unavailable(413, "CLIP_TOO_LONG");
  if (!fits(WHISPER_MODEL, seconds)) return unavailable(429, "DAILY_ALLOWANCE_USED");
  hour.push(now); usage.sessions.set(input.sessionKey, hour);

  // Nova-3 first (better on accents and trade words); Whisper turbo if Nova-3 refuses, answers in another shape, or the budget is short.
  if (fits(NOVA3_MODEL, seconds)) {
    usage.neurons += cost(NOVA3_MODEL, seconds);
    try {
      const text = novaText(await input.ai.run(NOVA3_MODEL, {
        audio: { body: new Blob([bytes], { type }).stream(), contentType: type },
        // keyterm is one string in the published schema; several terms are not confirmed, so trade words go to Whisper's prompt only.
        language: "en-GB", smart_format: true, punctuate: true, numerals: true,
      }));
      if (text !== null && text.trim()) return { status: 200, body: { text: text.trim(), engine: "nova-3" } };
    } catch { /* fall through to Whisper; nothing from the clip or the error is logged */ }
    if (!fits(WHISPER_MODEL, seconds)) return unavailable(429, "DAILY_ALLOWANCE_USED");
  }
  usage.neurons += cost(WHISPER_MODEL, seconds);
  try {
    const text = whisperText(await input.ai.run(WHISPER_MODEL, { audio: base64(bytes), language: "en", initial_prompt: WHISPER_PROMPT, vad_filter: true }));
    if (text === null) return unavailable(502, "SPEECH_FAILED");
    if (!text.trim()) return { status: 200, body: { text: "", engine: "whisper-large-v3-turbo" } };
    return { status: 200, body: { text: text.trim(), engine: "whisper-large-v3-turbo" } };
  } catch { return unavailable(502, "SPEECH_FAILED"); }
}
