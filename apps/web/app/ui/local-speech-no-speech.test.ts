import { afterEach, expect, it, vi } from "vitest";
import { createLocalSpeechAdapter } from "./local-speech";

// RT-FIX-21 P2-11 (desktop review 7280983085): the on-device recogniser reports no-speech when nothing was heard,
// so the page says "We didn't hear anything" (VOICE-1 no-speech journey) instead of ending silently.
function setUp(finalText: string) {
  const track = { stop: vi.fn() };
  class ScriptedWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null; onerror: unknown; onmessageerror: unknown; terminate = vi.fn();
    postMessage(message: { action: string }) {
      const reply = (data: unknown) => queueMicrotask(() => this.onmessage?.({ data }));
      if (message.action === "boot") reply({ event: "load", result: true });
      if (message.action === "create") reply({ event: "recognizer-ready" });
      if (message.action === "retrieveFinalResult") reply({ event: "result", result: { text: finalText } });
    }
  }
  const node = { connect() {}, disconnect() {}, onaudioprocess: null };
  class Context { sampleRate = 16000; destination = {}; resume() { return Promise.resolve(); } close() { return Promise.resolve(); }
    createMediaStreamSource() { return node; } createScriptProcessor() { return node; } }
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
  vi.stubGlobal("window", { AudioContext: Context });
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("Worker", ScriptedWorker);
}
afterEach(() => { vi.unstubAllGlobals(); });

it.each([["", ["error:no-speech"]], ["   ", ["error:no-speech"]], ["paint the walls", ["final:paint the walls", "end"]]] as const)(
  "a session whose final result is %j reports %j", async (finalText, expected) => {
    setUp(finalText);
    const adapter = createLocalSpeechAdapter(() => {})!;
    await adapter.install();
    const events: string[] = [];
    const session = adapter.start({ interim() {}, final: text => events.push(`final:${text}`), error: code => events.push(`error:${code}`), end: () => events.push("end") });
    session.stop();
    await vi.waitFor(() => expect(events.at(-1)).toMatch(/^(?:end|error:)/u));
    expect(events).toEqual(expected);
  });
