import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLocalSpeechAdapter } from "./local-speech";
import { dictationMessage, listeningFailure } from "./local-dictation";

// A recogniser stand-in: it loads, and answers the final-result request with the text a test sets.
let finalText = "";
let worker: ScriptedWorker | undefined;
class ScriptedWorker {
  constructor() { worker = this; }
  onmessage: ((event: { data: unknown }) => void) | null = null; onerror: unknown; onmessageerror: unknown;
  terminate = vi.fn();
  postMessage(message: { action: string }) {
    const reply = (data: unknown) => queueMicrotask(() => this.onmessage?.({ data }));
    if (message.action === "boot") reply({ event: "load", result: true });
    if (message.action === "create") reply({ event: "recognizer-ready" });
    if (message.action === "retrieveFinalResult") reply({ event: "result", result: { text: finalText } });
  }
}
class Context {
  sampleRate = 16000; destination = {};
  resume() { return Promise.resolve(); } close() { return Promise.resolve(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
}
beforeEach(() => {
  finalText = "";
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  vi.stubGlobal("window", { AudioContext: Context });
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("Worker", ScriptedWorker);
});
afterEach(() => { vi.unstubAllGlobals(); });

async function listen() {
  const adapter = createLocalSpeechAdapter(() => {})!;
  await adapter.install();
  const callbacks = { interim: vi.fn(), final: vi.fn(), error: vi.fn(), end: vi.fn() };
  const session = adapter.start(callbacks);
  return { callbacks, session };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

it("a session that ends after silence reports no-speech, which the page shows as its heard-nothing message", async () => {
  const { callbacks, session } = await listen();
  session.stop();
  await settled();
  expect(callbacks.error).toHaveBeenCalledWith("no-speech");
  expect(callbacks.end).not.toHaveBeenCalled();
  expect(dictationMessage(listeningFailure(callbacks.error.mock.calls[0]![0]), "Talk through a quote"))
    .toBe("We didn't hear anything. Press Talk through a quote to try again, or type below.");
});

it("an empty final after real words keeps the words and shows no error", async () => {
  const { callbacks, session } = await listen();
  // Words recognised while listening, then silence: the final result is empty.
  worker!.onmessage?.({ data: { event: "result", result: { text: "Retile the bathroom floor" } } });
  session.stop();
  await settled();
  expect(callbacks.final).toHaveBeenCalledWith("Retile the bathroom floor", "1:Retile the bathroom floor");
  expect(callbacks.error).not.toHaveBeenCalled();
  expect(callbacks.end).toHaveBeenCalledTimes(1);
});

it("cancel still shows nothing", async () => {
  const { callbacks, session } = await listen();
  session.cancel();
  await settled();
  expect(callbacks.error).not.toHaveBeenCalled();
  expect(callbacks.end).not.toHaveBeenCalled();
  expect(callbacks.final).not.toHaveBeenCalled();
});
