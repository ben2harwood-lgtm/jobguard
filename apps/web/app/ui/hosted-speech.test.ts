import { afterEach, expect, it, vi } from "vitest";
import { HOSTED_STOP_MARGIN_SECONDS, startHostedRecording } from "./hosted-speech";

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
