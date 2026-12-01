// Browser side of hosted speech (V2-SQ-P): record one clip with MediaRecorder, send it on Stop, get words back.
// Nothing is saved in the browser: the clip lives in memory until the request is sent and is then dropped.

export const HOSTED_SPEECH_ROUTE = "/api/speech/transcribe";
export type HostedClip = { blob: Blob; seconds: number };
export type HostedRecording = { stop(): Promise<HostedClip | null>; cancel(): void };
export type HostedTranscript = { ok: true; text: string } | { ok: false };

export function hostedSpeechSupported(): boolean {
  return typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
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

/** Starts recording after the microphone is granted. Throws getUserMedia's DOMException on refusal. */
/** Seconds short of the server's limit at which recording stops by itself. */
export const HOSTED_STOP_MARGIN_SECONDS = 3;

export async function startHostedRecording(maxSeconds: number, onLimit: () => void): Promise<HostedRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
  const mimeType = recorderType();
  let recorder: MediaRecorder;
  try { recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 }); }
  catch (error) { stream.getTracks().forEach(track => track.stop()); throw error; }
  const chunks: Blob[] = [], started = Date.now();
  let settled = false;
  const release = () => { clearTimeout(limit); stream.getTracks().forEach(track => track.stop()); };
  recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
  // Stop a little before the server's limit: timers run late and the encoder's last chunk can add up to a second,
  // and the server counts the actual frames.
  const limit = setTimeout(() => { if (!settled) onLimit(); }, Math.max(1, maxSeconds - HOSTED_STOP_MARGIN_SECONDS) * 1000);
  try { recorder.start(1000); } catch (error) { settled = true; release(); throw error; }
  return {
    stop() {
      if (settled) return Promise.resolve(null);
      settled = true;
      return new Promise(resolve => {
        recorder.onstop = () => {
          release();
          const seconds = Math.min(maxSeconds, Math.max(1, Math.ceil((Date.now() - started) / 1000)));
          const blob = new Blob(chunks.splice(0), { type: (recorder.mimeType || mimeType || "audio/webm").split(";")[0] ?? "audio/webm" });
          resolve(blob.size ? { blob, seconds } : null);
        };
        recorder.onerror = () => { release(); chunks.length = 0; resolve(null); };
        try { recorder.stop(); } catch { release(); chunks.length = 0; resolve(null); }
      });
    },
    cancel() {
      if (settled) return;
      settled = true; recorder.ondataavailable = null; recorder.onstop = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* already stopped */ }
      release(); chunks.length = 0;
    },
  };
}

/** Send one clip; returns the words or a plain failure (the screen then offers on-device voice). */
export async function transcribeHostedClip(clip: HostedClip, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<HostedTranscript> {
  try {
    const response = await fetchImpl(HOSTED_SPEECH_ROUTE, {
      method: "POST", credentials: "same-origin", cache: "no-store", ...(signal ? { signal } : {}), body: clip.blob,
      headers: { "Content-Type": clip.blob.type || "audio/webm", "X-Clip-Seconds": String(clip.seconds) },
    });
    if (!response.ok) return { ok: false };
    const body = await response.json() as { text?: unknown };
    return typeof body.text === "string" ? { ok: true, text: body.text.trim() } : { ok: false };
  } catch { return { ok: false }; }
}
