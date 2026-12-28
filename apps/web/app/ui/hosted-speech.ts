// Browser side of hosted speech (V2-SQ-P): record one clip with MediaRecorder, send it on Stop, get words back.
// Nothing is saved in the browser: the clip lives in memory until the request is sent and is then dropped.

import { cleanClipSpans, type UnsureSpan } from "./unsure-spans";
export const HOSTED_SPEECH_ROUTE = "/api/speech/transcribe";
/** heard: false when the meter worked and never reached speech level during the clip. */
export type HostedClip = { blob: Blob; seconds: number; heard?: boolean };
/** A phrase whose recorder failed: its audio is gone, so the screen shows it as missed words instead of leaving a gap. */
export type LostClip = { lost: true };
export type HostedPart = HostedClip | LostClip;
export const LOST_CLIP: LostClip = { lost: true };
export const isLost = (part: HostedPart): part is LostClip => "lost" in part;
/** A request to the speech service that has had no answer after this long is given up (and resent once by the screen). */
export const TRANSCRIBE_DEADLINE_MS = 30_000;
/** level(): loudness now, 0 to 1, from the microphone stream on this device (nothing is sent); null if it can't be measured. */
export type HostedRecording = { stop(): Promise<HostedPart | null>; cancel(): void; level(): number | null; stopsAfterSeconds: number };
/** Loudness (from level()) treated as speech for the meter and the "can't hear you" message. */
export const SPEECH_LEVEL = 0.15;
/** If the recorder has produced no audio data this long after starting, it is treated as not working. */
export const NO_DATA_MS = 3_000;
/** How long to wait for a recorder's stop event before using the audio it has already given. */
export const STOP_WAIT_MS = 3_000;

// iPhone Safari only lets audio processing run if the AudioContext is created or resumed inside the tap itself,
// before any await. The screen calls primeHostedAudio() first thing on the tap; the meter then reads from it.
let primed: AudioContext | null = null;
export function primeHostedAudio(): void {
  try {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    primed ??= new Context();
    void primed.resume?.()?.catch?.(() => {});
  } catch { primed = null; }
}
/** code: the server's refusal code, "NETWORK" if no answer arrived, or "BAD_ANSWER" for an unexpected one. */
export type HostedTranscript = { ok: true; text: string; unsure?: UnsureSpan[] } | { ok: false; code?: string };

export function hostedSpeechSupported(): boolean {
  return typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

/** Why this browser can't record for the speech service, or null if it can. In-app browsers often lack one of these. */
export function hostedSpeechBlocker(): "no_microphone" | "no_recorder" | null {
  if (typeof window === "undefined") return null;
  if (!navigator.mediaDevices?.getUserMedia) return "no_microphone";
  return typeof MediaRecorder === "undefined" ? "no_recorder" : null;
}

/** Ask the server whether hosted speech can take a clip now. Any doubt means no, and the on-device path is used. */
export async function hostedSpeechAvailable(fetchImpl: typeof fetch = fetch): Promise<{ available: boolean; maxSeconds: number }> {
  try {
    const response = await fetchImpl(HOSTED_SPEECH_ROUTE, { method: "GET", credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return { available: false, maxSeconds: 0 };
    const body = await response.json() as { available?: unknown; maxSeconds?: unknown };
    const maxSeconds = typeof body.maxSeconds === "number" && body.maxSeconds > 0 ? body.maxSeconds : 0;
    return { available: body.available === true && maxSeconds > 0, maxSeconds };
  } catch { return { available: false, maxSeconds: 0 }; }
}

function recorderType(): string | undefined {
  for (const type of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) if (MediaRecorder.isTypeSupported?.(type)) return type;
  return undefined;
}

/** Seconds short of the server's limit at which recording stops by itself. */
export const HOSTED_STOP_MARGIN_SECONDS = 3;

/** Pause detection for words-as-you-speak (V2-SQ-Q step 2). */
export const SEGMENT = { pauseMs: 700, minSpeechMs: 1_500, maxMs: 20_000, tickMs: 100 } as const;

/**
 * Starts recording after the microphone is granted. Throws getUserMedia's DOMException on refusal.
 * With onSegment, the take is cut into separate clips at pauses (about 0.7 s quiet after at least 1.5 s of speech) and
 * at most every 20 s; each clip is its own MediaRecorder run, so it decodes alone, and is handed over as it ends.
 * stop() ends the take and returns the last clip. If a new run cannot start, the current one simply carries on.
 */
export async function startHostedRecording(maxSeconds: number, onLimit: () => void, onNoData: () => void = () => {}, onSegment?: (part: HostedPart) => void): Promise<HostedRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
  const mimeType = recorderType();
  let settled = false, gotData = false;
  // broken: the recorder errored, or stopped by itself before we asked, so its audio is incomplete.
  type Run = { recorder: MediaRecorder; chunks: Blob[]; started: number; measured: boolean; heard: boolean; broken: boolean };
  const begin = (): Run => {
    const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
    const run: Run = { recorder, chunks: [], started: Date.now(), measured: false, heard: false, broken: false };
    recorder.ondataavailable = event => { if (event.data.size) { gotData = true; run.chunks.push(event.data); } };
    // Tracked from the start, so a failure while recording is not mistaken later for a complete phrase.
    recorder.onerror = () => { run.broken = true; run.chunks.length = 0; };
    recorder.onstop = () => { run.broken = true; run.chunks.length = 0; };
    recorder.start(1000);
    return run;
  };
  const clipOf = (run: Run): HostedClip | null => {
    const seconds = Math.min(maxSeconds, Math.max(1, Math.ceil((Date.now() - run.started) / 1000)));
    const blob = new Blob(run.chunks.splice(0), { type: (run.recorder.mimeType || mimeType || "audio/webm").split(";")[0] ?? "audio/webm" });
    return blob.size ? { blob, seconds, ...(run.measured && !run.heard ? { heard: false } : {}) } : null;
  };
  // A run's clip once its recorder has stopped. A recorder that errored or stopped by itself, or a cut phrase that gives no
  // audio, gives LOST_CLIP (shown as missed words); one whose stop event never comes gives what it has after STOP_WAIT_MS
  // (LOST_CLIP if nothing), so Finish never waits for ever. Only the last run of a take may give nothing at all.
  const finish = (run: Run, phrase: boolean) => new Promise<HostedPart | null>(resolve => {
    if (run.broken) { resolve(LOST_CLIP); return; }
    let over = false;
    const end = (part: HostedPart | null) => { if (over) return; over = true; clearTimeout(wait); resolve(part); };
    const salvage = () => end(clipOf(run) ?? LOST_CLIP);
    const wait = setTimeout(salvage, STOP_WAIT_MS);
    run.recorder.onstop = () => end(clipOf(run) ?? (phrase ? LOST_CLIP : null));
    run.recorder.onerror = () => { run.chunks.length = 0; end(LOST_CLIP); };
    try { run.recorder.stop(); } catch { salvage(); }
  });
  let current: Run;
  try { current = begin(); } catch (error) { stream.getTracks().forEach(track => track.stop()); throw error; }
  // The meter: an analyser on the same stream, read on this device only. Any failure just means no meter.
  let source: MediaStreamAudioSourceNode | null = null, analyser: AnalyserNode | null = null;
  try {
    if (primed) { source = primed.createMediaStreamSource(stream); analyser = primed.createAnalyser(); analyser.fftSize = 1024; source.connect(analyser); }
  } catch { source = null; analyser = null; }
  const samples = analyser ? new Float32Array(analyser.fftSize) : null;
  const level = (): number | null => {
    if (!analyser || !samples || primed?.state !== "running") return null;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.min(1, Math.sqrt(sum / samples.length) * 10);
  };
  // Stop a little before the server's limit: timers run late and the encoder's last chunk can add up to a second,
  // and the server counts the actual frames.
  const stopsAfterSeconds = Math.max(1, maxSeconds - HOSTED_STOP_MARGIN_SECONDS);
  const limit = setTimeout(() => { if (!settled) onLimit(); }, stopsAfterSeconds * 1000);
  // Data arrives every second (start(1000)); none after 3 s means the recorder is not working on this device.
  const noData = setTimeout(() => { if (!settled && !gotData) onNoData(); }, NO_DATA_MS);
  let speechMs = 0, quietMs = 0, segmenting = !!onSegment, cancelled = false;
  // Phrases already cut but whose recorder has not finished yet: stop() waits for them, in order, so none is lost.
  let pending: Promise<void> = Promise.resolve();
  const cut = () => {
    let next: Run;
    // Start the next run before stopping this one, so no words fall in a gap; if it can't start, keep one long clip.
    try { next = begin(); } catch { segmenting = false; return; }
    const done = current; current = next; speechMs = 0; quietMs = 0;
    // Stop it now (so two runs never overlap for long); only the hand-over waits, so clips still arrive in order.
    const finishing = finish(done, true);
    pending = pending.then(() => finishing).then(clip => { if (clip && !cancelled) onSegment?.(clip); });
  };
  const ticker = onSegment ? setInterval(() => {
    if (settled || !segmenting) return;
    const now = level();
    if (now !== null) { current.measured = true; if (now >= SPEECH_LEVEL) { current.heard = true; speechMs += SEGMENT.tickMs; quietMs = 0; } else quietMs += SEGMENT.tickMs; }
    if ((now !== null && speechMs >= SEGMENT.minSpeechMs && quietMs >= SEGMENT.pauseMs) || Date.now() - current.started >= SEGMENT.maxMs) cut();
  }, SEGMENT.tickMs) : null;
  const release = () => {
    clearTimeout(limit); clearTimeout(noData); if (ticker) clearInterval(ticker);
    try { source?.disconnect(); } catch { /* already gone */ }
    stream.getTracks().forEach(track => track.stop());
  };
  return {
    stopsAfterSeconds,
    level,
    stop() {
      if (settled) return Promise.resolve(null);
      settled = true;
      const run = current;
      const last = finish(run, false).then(clip => { release(); return clip; });
      // Earlier phrases still finishing are handed over first, so the last clip always comes after them.
      return Promise.all([pending, last]).then(([, clip]) => clip);
    },
    cancel() {
      if (settled) return;
      settled = true; cancelled = true;
      const run = current;
      run.recorder.ondataavailable = null; run.recorder.onstop = null;
      try { if (run.recorder.state !== "inactive") run.recorder.stop(); } catch { /* already stopped */ }
      release(); run.chunks.length = 0;
    },
  };
}

/** Send one clip; returns the words or a plain failure (the screen then offers on-device voice). */
export async function transcribeHostedClip(clip: HostedClip, signal?: AbortSignal, fetchImpl: typeof fetch = fetch, deadlineMs = TRANSCRIBE_DEADLINE_MS): Promise<HostedTranscript> {
  // Its own deadline, so a request that never answers ends as a failure (TIMEOUT) instead of holding the take open.
  const controller = new AbortController();
  let late = false;
  const deadline = setTimeout(() => { late = true; controller.abort(); }, deadlineMs);
  const forward = () => controller.abort();
  if (signal?.aborted) controller.abort(); else signal?.addEventListener("abort", forward, { once: true });
  const ask = async (): Promise<HostedTranscript> => {
    const response = await fetchImpl(HOSTED_SPEECH_ROUTE, {
      method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal, body: clip.blob,
      headers: { "Content-Type": clip.blob.type || "audio/webm", "X-Clip-Seconds": String(clip.seconds) },
    });
    const body = await response.json().catch(() => ({})) as { text?: unknown; code?: unknown; unsure?: unknown };
    if (!response.ok) return { ok: false, code: typeof body.code === "string" && /^[A-Z_]{1,40}$/.test(body.code) ? body.code : `HTTP_${response.status}` };
    if (typeof body.text !== "string") return { ok: false, code: "BAD_ANSWER" };
    // Q134: spans index the server's trimmed text; if trimming here changes it, they no longer fit and are dropped.
    const text = body.text.trim();
    const unsure = text === body.text ? cleanClipSpans(text, body.unsure) : [];
    return unsure.length ? { ok: true, text, unsure } : { ok: true, text };
  };
  const given = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(new Error("aborted"));
    else controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  try { return await Promise.race([ask(), given]); }
  catch { return { ok: false, code: late ? "TIMEOUT" : "NETWORK" }; }
  finally { clearTimeout(deadline); signal?.removeEventListener("abort", forward); }
}
