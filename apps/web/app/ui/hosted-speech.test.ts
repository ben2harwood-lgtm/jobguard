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
