import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_STOP_MARGIN_SECONDS, STOP_WAIT_MS, primeHostedAudio, startHostedRecording, transcribeHostedClip } from "./hosted-speech";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("stops by itself a few seconds before the server's limit, so a full-length take is not refused", async () => {
  vi.useFakeTimers();
  const track = { stop: vi.fn() };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) } });
  class FakeRecorder { static isTypeSupported = () => true; mimeType = "audio/webm"; ondataavailable: unknown = null; onstop: unknown = null; start = vi.fn(); stop = vi.fn(); }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  const onLimit = vi.fn();
  await startHostedRecording(120, onLimit);
  expect(HOSTED_STOP_MARGIN_SECONDS).toBeGreaterThanOrEqual(2);
  vi.advanceTimersByTime((120 - HOSTED_STOP_MARGIN_SECONDS) * 1000 - 1);
  expect(onLimit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(onLimit).toHaveBeenCalledTimes(1);
});

it("reports a recorder that has given no audio after 3 s, but not one that has", async () => {
  for (const gives of [false, true]) {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) } });
    let made: { ondataavailable: ((event: { data: Blob }) => void) | null } | null = null;
    class FakeRecorder { static isTypeSupported = () => true; mimeType = "audio/webm"; ondataavailable: ((event: { data: Blob }) => void) | null = null; onstop: unknown = null; start = vi.fn(); stop = vi.fn(); constructor() { made = this; } }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    const onNoData = vi.fn();
    const recording = await startHostedRecording(120, () => {}, onNoData);
    if (gives) made!.ondataavailable!({ data: new Blob(["x"]) });
    vi.advanceTimersByTime(3_000);
    expect(onNoData).toHaveBeenCalledTimes(gives ? 0 : 1);
    expect(recording.level()).toBeNull(); // no audio context in this test, so no meter reading rather than a false zero
    vi.useRealTimers(); vi.unstubAllGlobals();
  }
});

describe("words as you speak: one clip per phrase", () => {
  let amplitude = 0, recorders: FakeRun[] = [], failNext = false, holdStops = false;
  class FakeRun {
    static isTypeSupported = () => true;
    mimeType = "audio/webm"; state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null; onstop: (() => void) | null = null; onerror: unknown = null;
    constructor() { if (failNext) throw new Error("no second recorder"); recorders.push(this); }
    start() { this.state = "recording"; this.ondataavailable?.({ data: new Blob([`audio-${recorders.indexOf(this)}`]) }); }
    stop() { this.state = "inactive"; if (holdStops) return; queueMicrotask(() => this.onstop?.()); }
  }
  class FakeContext {
    state = "running"; resume = async () => {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 1024, getFloatTimeDomainData(samples: Float32Array) { samples.fill(amplitude); } }; }
  }
  beforeEach(() => {
    amplitude = 0; recorders = []; failNext = false; holdStops = false;
    vi.useFakeTimers();
    vi.stubGlobal("window", { AudioContext: FakeContext });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) } });
    vi.stubGlobal("MediaRecorder", FakeRun);
    primeHostedAudio();
  });
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const speak = (ms: number) => { amplitude = 0.05; vi.advanceTimersByTime(ms); };
  const pause = (ms: number) => { amplitude = 0.001; vi.advanceTimersByTime(ms); };

  it("cuts at a pause after enough speech, and at 20 s without one, each clip its own recorder run", async () => {
    const clips: { blob: Blob; seconds: number }[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => clips.push(clip));
    speak(1_000); pause(800); await settle();
    expect(clips).toHaveLength(0); // under 1.5 s of speech: no cut
    speak(1_600); pause(500); await settle();
    expect(clips).toHaveLength(0); // the pause is not yet 0.7 s
    pause(300); await settle();
    expect(clips).toHaveLength(1);
    expect(recorders).toHaveLength(2); // the next run started before the first stopped
    expect(await clips[0]!.blob.text()).toBe("audio-0");
    speak(20_100); await settle();
    expect(clips).toHaveLength(2); // forced cut at 20 s of unbroken speech
    const last = await (async () => { const done = recording.stop(); await vi.runOnlyPendingTimersAsync(); return done; })();
    expect(await last!.blob.text()).toBe("audio-2");
    expect(recorders).toHaveLength(3);
  });

  it("marks a clip the meter heard no speech in", async () => {
    const clips: { heard?: boolean }[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => clips.push(clip));
    pause(20_100); await settle();
    expect(clips).toHaveLength(1);
    expect(clips[0]!.heard).toBe(false);
    speak(500);
    const last = await (async () => { const done = recording.stop(); await vi.runOnlyPendingTimersAsync(); return done; })();
    expect(last!.heard).toBeUndefined(); // speech was heard: sent as usual
  });

  it("a phrase cut just before Finish is handed over before the last clip, not lost", async () => {
    const clips: string[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => { void clip.blob.text().then(name => clips.push(name)); });
    speak(2_000); pause(800); // the cut happens; the first recorder's onstop is still on its way
    const last = recording.stop();
    await vi.runOnlyPendingTimersAsync();
    const clip = await last;
    await settle();
    expect(clips).toEqual(["audio-0"]);
    expect(await clip!.blob.text()).toBe("audio-1");
  });

  it("each cut recorder is stopped at once; a late stop event still hands clips over in order", async () => {
    const clips: string[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => { void clip.blob.text().then(name => clips.push(name)); });
    holdStops = true;
    speak(2_000); pause(800); speak(2_000); pause(800); // two cuts, neither stop event has come yet
    expect(recorders.slice(0, 2).map(r => r.state)).toEqual(["inactive", "inactive"]);
    recorders[1]!.onstop!(); await settle();
    expect(clips).toEqual([]); // the second waits for the first
    recorders[0]!.onstop!(); await settle();
    expect(clips).toEqual(["audio-0", "audio-1"]);
    holdStops = false;
    const last = await (async () => { const done = recording.stop(); await vi.runOnlyPendingTimersAsync(); return done; })();
    expect(await last!.blob.text()).toBe("audio-2");
  });

  it("Finish never waits for ever: a stop event that never comes gives the audio already recorded", async () => {
    const clips: string[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => { void clip.blob.text().then(name => clips.push(name)); });
    holdStops = true;
    speak(2_000); pause(800);
    const done = recording.stop();
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
    const last = await done; await settle();
    expect(clips).toEqual(["audio-0"]);
    expect(await last!.blob.text()).toBe("audio-1");
  });

  it("a cut recorder that errors loses only its own clip; later ones still arrive", async () => {
    const clips: string[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => { void clip.blob.text().then(name => clips.push(name)); });
    holdStops = true;
    speak(2_000); pause(800);
    (recorders[0]!.onerror as () => void)();
    holdStops = false;
    speak(2_000); pause(800); await settle();
    const last = await (async () => { const d = recording.stop(); await vi.runOnlyPendingTimersAsync(); return d; })();
    await settle();
    expect(clips).toEqual(["audio-1"]);
    expect(await last!.blob.text()).toBe("audio-2");
  });

  it("Cancel during a cut hands nothing over", async () => {
    const clips: unknown[] = [];
    const recording = await startHostedRecording(120, () => {}, () => {}, clip => clips.push(clip));
    speak(2_000); pause(800);
    recording.cancel();
    await settle();
    expect(clips).toHaveLength(0);
  });

  it("if a new run cannot start, keeps recording one clip instead of losing words", async () => {
    const clips: unknown[] = [];
    await startHostedRecording(120, () => {}, () => {}, clip => clips.push(clip));
    failNext = true;
    speak(2_000); pause(800); await settle();
    expect(clips).toHaveLength(0);
    expect(recorders[0]!.state).toBe("recording");
  });

  it("without onSegment the take stays one clip (no cuts)", async () => {
    await startHostedRecording(120, () => {});
    speak(25_000); pause(1_000);
    expect(recorders).toHaveLength(1);
  });
});

it("passes the server's refusal code to the screen, and names a lost request", async () => {
  const clip = { blob: new Blob(["a"], { type: "audio/mp4" }), seconds: 2 };
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  expect(await transcribeHostedClip(clip, undefined, answer(415, { code: "UNREADABLE_AUDIO", fallback: true }))).toEqual({ ok: false, code: "UNREADABLE_AUDIO" });
  expect(await transcribeHostedClip(clip, undefined, answer(500, { code: "<script>" }))).toEqual({ ok: false, code: "HTTP_500" });
  expect(await transcribeHostedClip(clip, undefined, answer(200, { nothing: true }))).toEqual({ ok: false, code: "BAD_ANSWER" });
  expect(await transcribeHostedClip(clip, undefined, (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch)).toEqual({ ok: false, code: "NETWORK" });
  expect(await transcribeHostedClip(clip, undefined, answer(200, { text: " Kitchen. " }))).toEqual({ ok: true, text: "Kitchen." });
});
