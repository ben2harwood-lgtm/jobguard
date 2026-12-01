import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Same minimal hooks harness as walk-it-retry.test.tsx: render the real component as a function.
const hooks = vi.hoisted(() => {
  let cursor = 0, slots: any[] = [];
  const frames = new Map<string, any[]>(), cleanups: (() => void)[] = [];
  return {
    reset() { cursor = 0; frames.clear(); slots = []; },
    render(component = "solo") { cursor = 0; if (!frames.has(component)) frames.set(component, []); slots = frames.get(component)!; },
    cleanup() { for (const cleanup of cleanups.splice(0)) cleanup(); },
    useState(initial: any) {
      const index = cursor++, frame = slots;
      if (!(index in frame)) frame[index] = typeof initial === "function" ? initial() : initial;
      return [frame[index], (value: any) => { frame[index] = typeof value === "function" ? value(frame[index]) : value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useEffect(effect: () => void | (() => void), dependencies: unknown[]) {
      const index = cursor++, previous = slots[index] as unknown[] | undefined;
      if (previous && previous.length === dependencies.length && previous.every((value, i) => Object.is(value, dependencies[i]))) return;
      slots[index] = dependencies;
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
const hosted = vi.hoisted(() => ({
  supported: true, available: { available: true, maxSeconds: 120 },
  recording: { stop: async () => ({ blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }) as { blob: Blob; seconds: number } | null, cancel: () => {} },
  result: { ok: true, text: "Kitchen. New worktop, £600." } as { ok: true; text: string } | { ok: false },
  calls: { start: 0, transcribe: 0, cancel: 0, probe: 0 },
  onLimit: null as null | (() => void),
}));
vi.mock("./hosted-speech", () => ({
  hostedSpeechSupported: () => hosted.supported,
  hostedSpeechAvailable: async () => { hosted.calls.probe++; return hosted.available; },
  startHostedRecording: async (_max: number, onLimit: () => void) => { hosted.calls.start++; hosted.onLimit = onLimit; return { stop: () => hosted.recording.stop(), cancel: () => { hosted.calls.cancel++; } }; },
  transcribeHostedClip: async () => { hosted.calls.transcribe++; return hosted.result; },
}));
const local = vi.hoisted(() => ({ created: 0 }));
vi.mock("./local-speech", () => ({
  LOCAL_SPEECH_DOWNLOAD_MIB: "42.4",
  cancelLocalSpeech: () => {},
  createLocalSpeechAdapter: () => { local.created++; return null; },
}));
import { HOSTED_FALLBACK_MESSAGE, LocalDictation } from "./local-dictation";

type Node = React.ReactElement<Record<string, any>>;
function all(tree: React.ReactNode, match: (node: Node) => boolean): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(child => all(child, match));
  if (!React.isValidElement<Record<string, any>>(tree)) return [];
  return [...(match(tree) ? [tree] : []), ...all(tree.props.children, match)];
}
function text(tree: React.ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement<Record<string, any>>(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const HOSTED_NOTICE = "Your recording is sent to Cloudflare's speech service to be turned into words. JobGuard does not keep the recording. The words you check are sent to JobGuard when you press Make my draft.";
const LOCAL_NOTICE = "Your voice is turned into words on this device and no audio leaves it.";

function solo(hostedSpeech = true) {
  const onUse = vi.fn();
  const render = () => { hooks.render("solo"); return LocalDictation({ onUse, submitLabel: "Make my draft", hostedSpeech }); };
  const button = (label: string) => all(render(), node => node.type === "button" && text(node.props.children) === label)[0];
  return { render, button, onUse };
}

beforeEach(() => {
  hooks.reset();
  vi.stubGlobal("React", React); vi.stubGlobal("window", {});
  hosted.supported = true; hosted.available = { available: true, maxSeconds: 120 };
  hosted.recording = { stop: async () => ({ blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }), cancel: () => {} };
  hosted.result = { ok: true, text: "Kitchen. New worktop, £600." };
  hosted.calls = { start: 0, transcribe: 0, cancel: 0, probe: 0 }; hosted.onLimit = null; local.created = 0;
});
afterEach(() => { hooks.cleanup(); vi.unstubAllGlobals(); });

it("records, sends on Stop, and puts the returned words in the review box without making a draft by itself", async () => {
  const s = solo();
  s.render(); await flush();
  expect(text(s.render())).toContain(HOSTED_NOTICE);
  expect(text(s.render())).not.toContain(LOCAL_NOTICE);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(1);
  expect(text(s.render())).toContain("Recording. Your words are turned into text when you stop.");
  let resolveStop!: (value: { blob: Blob; seconds: number }) => void;
  hosted.recording.stop = () => new Promise(resolve => { resolveStop = resolve; });
  s.button("Stop listening")!.props.onClick(); await flush();
  expect(text(s.render())).toContain("Turning your words into text…");
  resolveStop({ blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }); await flush();
  const box = all(s.render(), node => node.type === "textarea")[0]!;
  expect(box.props.value).toBe("Kitchen. New worktop, £600.");
  expect(s.onUse).not.toHaveBeenCalled();
  box.props.onChange({ target: { value: "Kitchen. New worktop, £650." } });
  s.button("Use these words")!.props.onClick();
  expect(s.onUse).toHaveBeenCalledWith("Kitchen. New worktop, £650.", "Kitchen. New worktop, £600.", "hosted");
  expect(local.created).toBe(0);
});

it("a second clip adds to the words already there", async () => {
  const s = solo();
  s.render(); await flush();
  for (const words of ["Kitchen, new worktop.", "Bathroom, retile."]) {
    hosted.result = { ok: true, text: words };
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Stop listening")!.props.onClick(); await flush();
  }
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen, new worktop. Bathroom, retile.");
});

it("falls back to on-device voice when the speech service fails, and says so", async () => {
  hosted.result = { ok: false };
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Stop listening")!.props.onClick(); await flush();
  const view = text(s.render());
  expect(view).toContain(HOSTED_FALLBACK_MESSAGE("Talk through a quote"));
  expect(view).toContain(LOCAL_NOTICE);
  expect(view).not.toContain(HOSTED_NOTICE);
  expect(all(s.render(), node => node.type === "textarea")).toHaveLength(0);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(local.created).toBe(1);
  expect(hosted.calls.start).toBe(1);
});

it("uses on-device voice and its wording when the server says hosted speech is unavailable", async () => {
  hosted.available = { available: false, maxSeconds: 0 };
  const s = solo();
  s.render(); await flush();
  expect(text(s.render())).toContain(LOCAL_NOTICE);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(0);
  expect(local.created).toBe(1);
});

it("cancel while recording drops the clip and sends nothing", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Cancel dictation")!.props.onClick(); await flush();
  expect(hosted.calls.cancel).toBe(1);
  expect(hosted.calls.transcribe).toBe(0);
  expect(text(s.render())).not.toContain("Recording.");
});

it("an empty answer asks the person to try again instead of filling the box", async () => {
  hosted.result = { ok: true, text: "" };
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Stop listening")!.props.onClick(); await flush();
  expect(text(s.render())).toContain("We didn't hear anything.");
  expect(text(s.render())).toContain(HOSTED_NOTICE);
});

it("callers that do not opt in (such as Log an extra) never probe or use hosted speech", async () => {
  const s = solo(false);
  s.render(); await flush();
  expect(hosted.calls.probe).toBe(0);
  expect(text(s.render())).toContain(LOCAL_NOTICE);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(0);
  expect(local.created).toBe(1);
});

it("cancel while Stop is still finishing sends nothing and adds no words", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  let resolveStop!: (value: { blob: Blob; seconds: number }) => void;
  hosted.recording.stop = () => new Promise(resolve => { resolveStop = resolve; });
  s.button("Stop listening")!.props.onClick(); await flush();
  s.button("Cancel dictation")!.props.onClick(); await flush();
  resolveStop({ blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }); await flush();
  expect(hosted.calls.transcribe).toBe(0);
  expect(all(s.render(), node => node.type === "textarea")).toHaveLength(0);
});

it("at the time limit the recording stops and is sent only if the person chooses to", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(text(s.render())).toContain("Recording stops by itself after 2 minutes.");
  hosted.onLimit!(); await flush();
  expect(hosted.calls.transcribe).toBe(0);
  expect(text(s.render())).toContain("Recording stopped at 2 minutes. Send it to be turned into words, or discard it.");
  s.button("Discard recording")!.props.onClick(); await flush();
  expect(hosted.calls.transcribe).toBe(0);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  hosted.onLimit!(); await flush();
  s.button("Turn into words")!.props.onClick(); await flush();
  expect(hosted.calls.transcribe).toBe(1);
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £600.");
});

it("while a take stopped at the time limit is still finishing, a new take or Use cannot replace it", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  let finish!: (clip: { blob: Blob; seconds: number } | null) => void;
  hosted.recording.stop = () => new Promise(resolve => { finish = resolve; });
  hosted.onLimit!(); await flush();
  expect(text(s.render())).toContain("Finishing the recording…");
  expect(s.button("Talk through a quote")!.props.disabled).toBe(true);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(1);
  finish({ blob: new Blob(["a"], { type: "audio/webm" }), seconds: 117 }); await flush();
  expect(text(s.render())).toContain("Recording stopped at 2 minutes. Send it to be turned into words, or discard it.");
  s.button("Turn into words")!.props.onClick(); await flush();
  expect(hosted.calls.transcribe).toBe(1);
});

it("Discard after the time limit drops only that clip and keeps edits to the words already there", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Stop listening")!.props.onClick(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  hosted.onLimit!(); await flush();
  all(s.render(), node => node.type === "textarea")[0]!.props.onChange({ target: { value: "Kitchen. New worktop, £650." } });
  s.button("Discard recording")!.props.onClick(); await flush();
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £650.");
  expect(hosted.calls.transcribe).toBe(1);
});

it("cancel while the words are being made keeps the words and edits already there, and adds none", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Stop listening")!.props.onClick(); await flush();
  all(s.render(), node => node.type === "textarea")[0]!.props.onChange({ target: { value: "Kitchen. New worktop, £650." } });
  s.button("Talk through a quote")!.props.onClick(); await flush();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  hosted.recording.stop = async () => { await gate; return { blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }; };
  s.button("Stop listening")!.props.onClick(); await flush();
  s.button("Cancel dictation")!.props.onClick(); await flush();
  release(); await flush();
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £650.");
  expect(hosted.calls.transcribe).toBe(1);
});

it("asks again before each take and switches to on-device voice when no clip is left", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Stop listening")!.props.onClick(); await flush();
  hosted.available = { available: false, maxSeconds: 0 };
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(1);
  expect(text(s.render())).toContain("The speech service can't take another recording right now");
  expect(text(s.render())).toContain(LOCAL_NOTICE);
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £600.");
});
