// Hosted speech-to-text for the practice spoken quote (V2-SQ-P).
// One recorded clip in, `{ text }` out, through the Cloudflare Workers AI binding on the account the preview already uses.
// Off unless the deployment opts in with JOBGUARD_HOSTED_SPEECH=workers-ai, and only in synthetic_demo (practice data).
// The clip is held in memory for the one model call only: it is never written to the database, logs, storage or a cache.
// Spending guard: Workers AI gives 10,000 Neurons a day free. Before any model call the route reserves the clip's cost in
// one shared quota (a Durable Object, so every Worker instance counts against the same 6,000-Neuron day and the same
// 900 audio seconds an hour per session, however they are split into clips), using the length read from the audio itself. Past either limit it refuses, and the
// screen falls back to on-device voice.
import { audioFacts } from "./audio-duration";
import { QUOTA_CLIPS_PER_HOUR, QUOTA_DAILY_NEURONS, QUOTA_SECONDS_PER_HOUR, type SpeechQuota } from "./speech-quota";

export const HOSTED_SPEECH_FLAG = "workers-ai";
export const HOSTED_SPEECH_MAX_BYTES = 2 * 1024 * 1024;
// Opus clips are recorded at 32 kbit/s, so two minutes is about 480 KB; only Safari's AAC (mp4) needs the larger cap.
const MAX_BYTES_BY_TYPE: Record<string, number> = { "audio/webm": 640 * 1024, "audio/ogg": 640 * 1024, "audio/mp4": HOSTED_SPEECH_MAX_BYTES };
export const HOSTED_SPEECH_MAX_SECONDS = 120;
export const HOSTED_SPEECH_CLIPS_PER_HOUR = QUOTA_CLIPS_PER_HOUR;
export const HOSTED_SPEECH_SECONDS_PER_HOUR = QUOTA_SECONDS_PER_HOUR;
/** The status says yes only while a session has at least this much audio left this hour. */
const STATUS_MIN_SECONDS = 10;
export const HOSTED_SPEECH_DAILY_NEURONS = QUOTA_DAILY_NEURONS;
/** A model call that takes longer than this is abandoned. */
export const HOSTED_SPEECH_MODEL_DEADLINE_MS = 25_000;
export const NOVA3_MODEL = "@cf/deepgram/nova-3";
export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
// Cloudflare's published rates (read 30 Nov 2026): Neurons per audio minute.
const NEURONS_PER_MINUTE = { [NOVA3_MODEL]: 472.73, [WHISPER_MODEL]: 46.63 } as const;
// Only what MediaRecorder produces, and the bytes must agree with the declared type.
const ALLOWED_TYPES = new Set(["audio/webm", "audio/ogg", "audio/mp4"]);
const TRADE_TERMS = ["worktop", "sockets", "skirting", "architrave", "plasterboard", "consumer unit", "first fix", "second fix", "make good", "supply and fit", "splashback", "coving", "screed", "tiling"];
const WHISPER_PROMPT = `A UK builder describing a job room by room, with prices in pounds. Words: ${TRADE_TERMS.join(", ")}, pounds, per square metre.`;

export type SpeechModel = keyof typeof NEURONS_PER_MINUTE;
export type AiBinding = { run(model: string, input: Record<string, unknown>): Promise<unknown> };
export type SpeechEnv = Record<string, string | undefined>;
export type SpeechAnswer = { status: number; body: Record<string, unknown> };
export type ReadLimited = (maxBytes: number) => Promise<Uint8Array | "too_large">;

const cost = (model: SpeechModel, seconds: number) => Math.ceil(NEURONS_PER_MINUTE[model] * seconds / 60);
const unavailable = (status: number, code: string): SpeechAnswer => ({ status, body: { code, fallback: true } });
export const hostedSpeechEnabled = (env: SpeechEnv) => env.JOBGUARD_ENV === "synthetic_demo" && env.JOBGUARD_HOSTED_SPEECH === HOSTED_SPEECH_FLAG;

/** Whether the screen should record for this verified session now (no model call). `principal` is null when unverified. */
export async function hostedSpeechStatus(env: SpeechEnv, ai: AiBinding | null, quota: SpeechQuota | null, principal: string | null, now = Date.now()): Promise<SpeechAnswer> {
  if (!hostedSpeechEnabled(env)) return unavailable(404, "NOT_AVAILABLE");
  const available = ai !== null && quota !== null && principal !== null
    && (await quota.run({ op: "status", principal, need: cost(WHISPER_MODEL, HOSTED_SPEECH_MAX_SECONDS), seconds: STATUS_MIN_SECONDS, now })).ok;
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

type NovaWord = { start?: unknown; end?: unknown; confidence?: unknown; punctuated_word?: unknown; word?: unknown };
type NovaResult = { results?: { channels?: { alternatives?: { transcript?: unknown; words?: NovaWord[] }[] }[] } };
/** Q134: a figure word heard below this confidence is sent back as unsure; the readers never save a figure citing it. */
export const UNSURE_WORD_CONFIDENCE = 0.6;
const FIGURE_WORD = /\d|£|(?<![\p{L}])(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|k|pounds?|quid|dozen|couple|pair)(?![\p{L}])/iu;
export type UnsureSpan = { start: number; end: number };
/** Places each word on the transcript in order (plan C3). A figure word below the threshold becomes a span of the
 * trimmed transcript. If any word cannot be placed, the clip has no spans (exactly today's behaviour). */
export function unsureSpans(transcript: string, words: readonly NovaWord[] | undefined): UnsureSpan[] {
  if (!Array.isArray(words) || !words.length) return [];
  const lead = transcript.length - transcript.trimStart().length;
  const spans: UnsureSpan[] = [];
  let at = 0;
  for (const word of words) {
    const said = typeof word.punctuated_word === "string" ? word.punctuated_word : typeof word.word === "string" ? word.word : null;
    if (!said) return [];
    const found = transcript.indexOf(said, at);
    if (found < 0 || /\S/u.test(transcript.slice(at, found))) return [];
    at = found + said.length;
    const confidence = typeof word.confidence === "number" && Number.isFinite(word.confidence) ? word.confidence : 1;
    if (confidence < UNSURE_WORD_CONFIDENCE && FIGURE_WORD.test(said)) {
      const core = said.replace(/^[^\p{L}\d£]+|[^\p{L}\d]+$/gu, "");
      const start = found - lead + said.indexOf(core);
      if (core && start >= 0) spans.push({ start, end: start + core.length });
    }
  }
  return spans.slice(0, 200);
}
function novaText(result: unknown): { text: string; seconds: number; unsure: UnsureSpan[] } | null {
  const alternative = (result as NovaResult | null)?.results?.channels?.[0]?.alternatives?.[0];
  if (typeof alternative?.transcript !== "string") return null;
  const end = alternative.words?.at(-1)?.end;
  return { text: alternative.transcript, seconds: typeof end === "number" && Number.isFinite(end) ? end : 0, unsure: unsureSpans(alternative.transcript, alternative.words) };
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
 * Turn one clip into words. Cheap refusals first; then the practice session is authenticated (its verified digest is the
 * hourly quota key); then the body is read under its cap, the audio's own length is read, and the clip's cost is
 * reserved in the shared quota before any model call.
 */
export async function transcribeClip(input: {
  env: SpeechEnv; ai: AiBinding | null; quota: SpeechQuota | null; checkedOrigin: boolean; contentType: string | null; declaredSeconds: string | null;
  contentLength: string | null; search: string; authenticate: () => Promise<string | SpeechAnswer>; readBody: ReadLimited;
  cancelled?: () => boolean; now?: () => number; deadlineMs?: number; holdId?: () => string;
}): Promise<SpeechAnswer> {
  const now = input.now ?? Date.now, cancelled = input.cancelled ?? (() => false), deadline = input.deadlineMs ?? HOSTED_SPEECH_MODEL_DEADLINE_MS;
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
  // Both the model and the shared quota must be there; without the quota nothing is sent (fail closed).
  if (!input.ai || !input.quota) return unavailable(503, "SPEECH_UNAVAILABLE");
  const ai = input.ai, quota = input.quota;
  const principal = await input.authenticate();
  if (typeof principal !== "string") return principal;

  let bytes: Uint8Array | "too_large";
  try { bytes = await input.readBody(HOSTED_SPEECH_MAX_BYTES); } catch { return unavailable(400, "INVALID_CLIP"); }
  if (bytes === "too_large") return unavailable(413, "CLIP_TOO_LARGE");
  if (bytes.byteLength === 0) return unavailable(400, "INVALID_CLIP");
  if (sniffAudio(bytes) !== type) return unavailable(415, "UNSUPPORTED_AUDIO");
  if (bytes.byteLength > MAX_BYTES_BY_TYPE[type]!) return unavailable(413, "CLIP_TOO_LARGE");
  // The audio's own length, read from the container, decides the limit and the charge; a video track is refused.
  const facts = audioFacts(type, bytes);
  if (facts.video) return unavailable(415, "UNSUPPORTED_AUDIO");
  if (facts.seconds !== null && facts.seconds > HOSTED_SPEECH_MAX_SECONDS) return unavailable(413, "CLIP_TOO_LONG");
  // A clip whose frames cannot be counted is refused: size alone cannot bound how long a low-bitrate clip plays.
  if (facts.seconds === null) return unavailable(415, "UNREADABLE_AUDIO");
  // The size gives a floor too: a clip is charged as at least as long as its bytes would last at the highest bitrate
  // accepted for its type (the per-type cap is two minutes at that bitrate), whatever its frames say.
  const sizeSeconds = Math.ceil((bytes.byteLength * HOSTED_SPEECH_MAX_SECONDS) / MAX_BYTES_BY_TYPE[type]!);
  const seconds = Math.max(1, Math.ceil(facts.seconds), sizeSeconds);
  if (cancelled()) return unavailable(499, "CANCELLED");

  const id = (input.holdId ?? (() => crypto.randomUUID()))();
  let held = 0;
  const reserve = async (neurons: number) => { const answer = await quota.run({ op: "reserve", principal, neurons, seconds, now: now(), id }); if (answer.ok) held = neurons; return answer; };
  const extend = async (neurons: number) => { const answer = await quota.run({ op: "extend", id, neurons, now: now() }); if (answer.ok) held += neurons; return answer.ok; };
  const settle = (neurons: number) => quota.run({ op: "settle", id, neurons: Math.max(neurons, 0), now: now() });
  // Charge the length the model heard if it is longer than the reading (never less than the reading).
  const charge = (model: SpeechModel, heard: number) => cost(model, Math.max(seconds, Math.ceil(heard)));

  // Nova-3 first (better on accents and trade words) when the allowance covers it; otherwise, or if Nova-3 refuses or
  // answers in another shape, Whisper turbo.
  let reservation = await reserve(cost(NOVA3_MODEL, seconds));
  const novaAllowed = reservation.ok;
  // A quota answer that is not a limit (an older or broken quota Worker) is named as such, never as a used allowance.
  const refusal = (code: string | undefined) => code === "TOO_MANY_CLIPS" ? unavailable(429, "TOO_MANY_CLIPS")
    : code === "DAILY_ALLOWANCE_USED" ? unavailable(429, "DAILY_ALLOWANCE_USED") : unavailable(503, "QUOTA_UNAVAILABLE");
  if (!novaAllowed) {
    if (reservation.code !== "DAILY_ALLOWANCE_USED") return refusal(reservation.code);
    reservation = await reserve(cost(WHISPER_MODEL, seconds));
    if (!reservation.ok) return refusal(reservation.code);
  }
  if (cancelled()) { await quota.run({ op: "release", id, now: now() }); return unavailable(499, "CANCELLED"); }

  let spent = 0;
  if (novaAllowed) {
    let timedOut = false;
    try {
      const heard = novaText(await withDeadline(ai.run(NOVA3_MODEL, {
        audio: { body: new Blob([bytes as Uint8Array<ArrayBuffer>], { type }).stream(), contentType: type },
        // keyterm is one string in the published schema; several terms are not confirmed, so trade words go to Whisper's prompt only.
        language: "en-GB", smart_format: true, punctuate: true, numerals: true,
      }), deadline));
      if (heard !== null && heard.text.trim()) {
        await settle(charge(NOVA3_MODEL, heard.seconds));
        // Q134: unsure figure words as spans of the returned text; omitted when there are none (plan C7).
        return { status: 200, body: { text: heard.text.trim(), engine: "nova-3", ...(heard.unsure.length ? { unsure: heard.unsure } : {}) } };
      }
    } catch (error) { timedOut = (error as Error | null)?.message === "deadline"; /* nothing from the clip or the error is logged */ }
    spent = held;
    // A Nova-3 call past the deadline may still be running: never send the same clip to a second model alongside it.
    if (timedOut) return unavailable(504, "SPEECH_TIMED_OUT");
    if (cancelled()) return unavailable(499, "CANCELLED");
    if (!await extend(cost(WHISPER_MODEL, seconds))) return unavailable(429, "DAILY_ALLOWANCE_USED");
  }
  try {
    const heard = whisperText(await withDeadline(ai.run(WHISPER_MODEL, { audio: base64(bytes), language: "en", initial_prompt: WHISPER_PROMPT, vad_filter: true }), deadline));
    if (heard === null) return unavailable(502, "SPEECH_FAILED");
    await settle(spent + charge(WHISPER_MODEL, heard.seconds));
    return { status: 200, body: { text: heard.text.trim(), engine: "whisper-large-v3-turbo" } };
  } catch { return unavailable(502, "SPEECH_FAILED"); }
}
