import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  recording: { stop: async () => ({ blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }) as { blob: Blob; seconds: number; heard?: boolean } | { lost: true } | null, cancel: () => {} },
  result: { ok: true, text: "Kitchen. New worktop, £600." } as { ok: true; text: string } | { ok: false },
  calls: { start: 0, transcribe: 0, cancel: 0, probe: 0, prime: 0 },
  onLimit: null as null | (() => void),
  onNoData: null as null | (() => void),
  level: null as number | null,
  blocker: null as null | "no_microphone" | "no_recorder",
  micWait: null as null | Promise<void>,
  probeWait: null as null | Promise<void>,
  onSegment: null as null | ((clip: { blob: Blob; seconds: number; heard?: boolean } | { lost: true }) => void),
  answer: null as null | ((clip: { blob: Blob }) => Promise<{ ok: true; text: string } | { ok: false }>),
}));
vi.mock("./hosted-speech", () => ({
  hostedSpeechSupported: () => hosted.supported,
  hostedSpeechBlocker: () => hosted.blocker,
  primeHostedAudio: () => { hosted.calls.prime++; },
  SPEECH_LEVEL: 0.15,
  hostedSpeechAvailable: async () => { hosted.calls.probe++; if (hosted.probeWait) await hosted.probeWait; return hosted.available; },
  startHostedRecording: async (_max: number, onLimit: () => void, onNoData: () => void, onSegment?: (clip: { blob: Blob; seconds: number; heard?: boolean } | { lost: true }) => void) => {
    hosted.calls.start++; hosted.onLimit = onLimit; hosted.onNoData = onNoData; hosted.onSegment = onSegment ?? null;
    if (hosted.micWait) await hosted.micWait;
    return { stop: () => hosted.recording.stop(), cancel: () => { hosted.calls.cancel++; }, level: () => hosted.level, stopsAfterSeconds: 117 };
  },
  isLost: (part: object) => "lost" in part,
  transcribeHostedClip: async (clip: { blob: Blob }) => { hosted.calls.transcribe++; return hosted.answer ? hosted.answer(clip) : hosted.result; },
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
const HOSTED_NOTICE = "Your recording is sent to Cloudflare's speech service to be turned into words. Complete Works does not keep the recording. The words you check are sent to Complete Works when you press Make my draft.";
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
  hosted.calls = { start: 0, transcribe: 0, cancel: 0, probe: 0, prime: 0 }; hosted.onLimit = null; hosted.onNoData = null; hosted.level = null; hosted.blocker = null; hosted.micWait = null; hosted.probeWait = null; hosted.onSegment = null; hosted.answer = null; local.created = 0;
});
afterEach(() => { hooks.cleanup(); vi.unstubAllGlobals(); });

it("records, sends on Stop, and puts the returned words in the review box without making a draft by itself", async () => {
  const s = solo();
  s.render(); await flush();
  expect(text(s.render())).toContain(HOSTED_NOTICE);
  expect(text(s.render())).not.toContain(LOCAL_NOTICE);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(1);
  expect(text(s.render())).toContain("Recording 0:00");
  expect(text(s.render())).toContain("Your words appear when you press Finish and show my words.");
  expect(hosted.calls.prime).toBe(1);
  let resolveStop!: (value: { blob: Blob; seconds: number }) => void;
  hosted.recording.stop = () => new Promise(resolve => { resolveStop = resolve; });
  s.button("Finish and show my words")!.props.onClick(); await flush();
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

it("Q144: tells the form when words are waiting unused, and stops once they are used", async () => {
  const onUse = vi.fn(), onPending = vi.fn();
  const render = () => { hooks.render("pending"); return LocalDictation({ onUse, submitLabel: "Add extra", hostedSpeech: true, onPending }); };
  const button = (label: string) => all(render(), node => node.type === "button" && text(node.props.children) === label)[0];
  render(); await flush();
  expect(onPending).toHaveBeenLastCalledWith(false);
  button("Talk through a quote")!.props.onClick(); await flush(); render();
  expect(onPending).toHaveBeenLastCalledWith(true);
  button("Finish and show my words")!.props.onClick(); await flush(); render();
  expect(onPending).toHaveBeenLastCalledWith(true); // words to review, not used yet
  button("Use these words")!.props.onClick(); render();
  expect(onPending).toHaveBeenLastCalledWith(false);
});

it("a second clip adds to the words already there", async () => {
  const s = solo();
  s.render(); await flush();
  for (const words of ["Kitchen, new worktop.", "Bathroom, retile."]) {
    hosted.result = { ok: true, text: words };
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
  }
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen, new worktop. Bathroom, retile.");
});

it("when the speech service fails it says why with the code, keeps the recording for one Try again, then moves to on-device voice", async () => {
  hosted.result = { ok: false, code: "SPEECH_FAILED" } as never;
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Finish and show my words")!.props.onClick(); await flush();
  let view = text(s.render());
  expect(view).toContain("The speech service isn't working right now.");
  expect(view).toContain("Code: SPEECH_FAILED");
  expect(view).toContain(HOSTED_NOTICE); // not switched yet
  expect(hosted.calls.transcribe).toBe(2); // the phrase was already resent once by itself
  s.button("Try again")!.props.onClick(); await flush();
  expect(hosted.calls.transcribe).toBe(3); // the same recording, sent once more
  view = text(s.render());
  expect(view).toContain(HOSTED_FALLBACK_MESSAGE("Talk through a quote"));
  expect(view).toContain("Code: SPEECH_FAILED");
  expect(view).toContain(LOCAL_NOTICE);
  expect(s.button("Try again")).toBeUndefined();
  expect(all(s.render(), node => node.type === "textarea")).toHaveLength(0);
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(local.created).toBe(1);
  expect(hosted.calls.start).toBe(1);
});

it("Try again that works puts the words in the review box", async () => {
  hosted.result = { ok: false, code: "SPEECH_TIMED_OUT" } as never;
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Finish and show my words")!.props.onClick(); await flush();
  expect(text(s.render())).toContain("The speech service took too long to answer.");
  hosted.result = { ok: true, text: "Kitchen." };
  s.button("Try again")!.props.onClick(); await flush();
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen.");
  expect(text(s.render())).not.toContain("Code:");
});

it.each([
  ["DAILY_ALLOWANCE_USED", "Today's free speech allowance is used up."],
  ["UNAUTHENTICATED", "Your practice session has ended. Reload the page to start again."],
])("a refusal that a resend cannot fix (%s) says why and moves to on-device straight away", async (code, reason) => {
  hosted.result = { ok: false, code } as never;
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Finish and show my words")!.props.onClick(); await flush();
  const view = text(s.render());
  expect(view).toContain(reason);
  expect(view).toContain(`Code: ${code}`);
  expect(view).toContain(LOCAL_NOTICE);
  expect(s.button("Try again")).toBeUndefined();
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
  s.button("Finish and show my words")!.props.onClick(); await flush();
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
  s.button("Finish and show my words")!.props.onClick(); await flush();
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
  expect(text(s.render())).toContain("Recording stopped at 2 minutes. Send the last part to be turned into words, or discard it.");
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
  expect(text(s.render())).toContain("Recording stopped at 2 minutes. Send the last part to be turned into words, or discard it.");
  s.button("Turn into words")!.props.onClick(); await flush();
  expect(hosted.calls.transcribe).toBe(1);
});

it("Discard after the time limit drops only that clip and keeps edits to the words already there", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Finish and show my words")!.props.onClick(); await flush();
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
  s.button("Finish and show my words")!.props.onClick(); await flush();
  all(s.render(), node => node.type === "textarea")[0]!.props.onChange({ target: { value: "Kitchen. New worktop, £650." } });
  s.button("Talk through a quote")!.props.onClick(); await flush();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  hosted.recording.stop = async () => { await gate; return { blob: new Blob(["a"], { type: "audio/webm" }), seconds: 4 }; };
  s.button("Finish and show my words")!.props.onClick(); await flush();
  s.button("Cancel dictation")!.props.onClick(); await flush();
  release(); await flush();
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £650.");
  expect(hosted.calls.transcribe).toBe(1);
});

it("asks again before each take and switches to on-device voice when no clip is left", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  s.button("Finish and show my words")!.props.onClick(); await flush();
  hosted.available = { available: false, maxSeconds: 0 };
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(1);
  expect(text(s.render())).toContain("The speech service can't take another recording right now");
  expect(text(s.render())).toContain(LOCAL_NOTICE);
  expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £600.");
});

const meter = (tree: React.ReactNode) => all(tree, node => node.props["data-testid"] === "voice-meter")[0];

it("shows a moving level meter, a timer and the finish button in place of the start button while recording", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    expect(s.button("Talk through a quote")).toBeUndefined();
    expect(s.button("Finish and show my words")).toBeDefined();
    hosted.level = 0.6; vi.advanceTimersByTime(7_000);
    let tree = s.render();
    expect(meter(tree)!.props["aria-label"]).toBe("Hearing you");
    expect(meter(tree)!.props.style.height).toBeGreaterThanOrEqual(44);
    expect(text(tree)).toContain("Recording 0:07");
    expect(text(tree)).not.toContain("left");
    expect(text(tree)).not.toContain("I can't hear you");
    hosted.level = 0.01; vi.advanceTimersByTime(4_000);
    tree = s.render();
    expect(meter(tree)!.props["aria-label"]).toBe("Not hearing anything");
    expect(text(tree)).not.toContain("I can't hear you"); // under 5 s of quiet
    vi.advanceTimersByTime(1_200);
    expect(text(s.render())).toContain("I can't hear you. Check the microphone is not muted, or type the job below.");
    hosted.level = 0.5; vi.advanceTimersByTime(400);
    expect(text(s.render())).not.toContain("I can't hear you");
    vi.advanceTimersByTime(100_000); // 1:52 of 1:57
    expect(text(s.render())).toContain("0:04 left");
    expect(hosted.calls.transcribe).toBe(0); // the meter never sends anything
  } finally { vi.useRealTimers(); }
});

it("says it can't hear anything after 5 s of silence from the start, and keeps recording", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.level = 0; vi.advanceTimersByTime(5_200);
    expect(text(s.render())).toContain("I can't hear you.");
    expect(s.button("Finish and show my words")).toBeDefined();
    expect(hosted.calls.cancel).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("without a meter reading it never claims it can't hear you", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.level = null; vi.advanceTimersByTime(10_000);
    const tree = s.render();
    expect(text(tree)).not.toContain("I can't hear you");
    expect(meter(tree)!.props["aria-label"]).toBe("Recording");
  } finally { vi.useRealTimers(); }
});

it("a recorder that gives no data drops the take, sends nothing and switches to on-device voice", async () => {
  const s = solo();
  s.render(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  hosted.onNoData!(); await flush();
  const tree = s.render();
  expect(hosted.calls.cancel).toBe(1);
  expect(hosted.calls.transcribe).toBe(0);
  expect(text(tree)).toContain("The recording isn't picking anything up on this device, so voice now works on this device instead.");
  expect(s.button("Finish and show my words")).toBeUndefined();
  expect(all(tree, node => node.type === "section")[0]!.props["aria-label"]).toBe("On-device dictation");
});

it("explains the microphone question if the browser has not answered within 4 s, and Cancel stops waiting", async () => {
  let grant!: () => void;
  hosted.micWait = new Promise(resolve => { grant = resolve; });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const s = solo();
    s.render(); await vi.advanceTimersByTimeAsync(0);
    s.button("Talk through a quote")!.props.onClick(); await vi.advanceTimersByTimeAsync(0);
    expect(text(s.render())).toContain("Getting the microphone ready…");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(text(s.render())).toContain("Your browser is asking to use the microphone. Press Allow. If you see no question, open this page in Safari or Chrome.");
    s.button("Cancel")!.props.onClick();
    grant(); await vi.advanceTimersByTimeAsync(0);
    expect(hosted.calls.cancel).toBe(1);
    expect(s.button("Finish and show my words")).toBeUndefined();
    expect(text(s.render())).not.toContain("Press Allow");
  } finally { vi.useRealTimers(); }
});

it.each([
  ["no_microphone", "This browser can't use the microphone. Open this page in Safari or Chrome, or type the job below."],
  ["no_recorder", "This browser can't record for the speech service, so voice works on this device instead."],
] as const)("says plainly when the browser can't record (%s)", async (blocker, message) => {
  hosted.supported = false; hosted.blocker = blocker;
  const s = solo();
  s.render(); await flush();
  expect(text(s.render())).toContain(message);
  expect(hosted.calls.probe).toBe(0);
});

it("the start button says Getting ready and is disabled until the page is live", () => {
  const s = solo();
  const first = s.render(); // server render: effects have not run yet in a real browser
  const before = all(first, node => node.type === "button")[0]!;
  expect(text(before.props.children)).toBe("Getting ready…");
  expect(before.props.disabled).toBe(true);
});

it("a press before the speech service answers waits for it, then records with the hosted path", async () => {
  let answer!: () => void;
  hosted.probeWait = new Promise(resolve => { answer = resolve; });
  const s = solo();
  s.render(); await flush();
  const waiting = s.button("Getting ready…")!;
  expect(waiting.props.disabled).toBe(true);
  waiting.props.onClick(); await flush();
  expect(local.created).toBe(0);
  expect(hosted.calls.start).toBe(0);
  answer(); await flush();
  s.button("Talk through a quote")!.props.onClick(); await flush();
  expect(hosted.calls.start).toBe(1);
  expect(local.created).toBe(0);
  expect(s.button("Finish and show my words")).toBeDefined();
});

it("if the speech service has not answered in 4 s, voice works on this device and a late answer does not relabel it", async () => {
  let answer!: () => void;
  hosted.probeWait = new Promise(resolve => { answer = resolve; });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const s = solo();
    s.render(); await vi.advanceTimersByTimeAsync(0);
    expect(s.button("Getting ready…")).toBeDefined();
    await vi.advanceTimersByTimeAsync(4_000);
    s.button("Talk through a quote")!.props.onClick(); await vi.advanceTimersByTimeAsync(0);
    expect(local.created).toBe(1); // the on-device engine (null in this test, so it reports unavailable)
    answer(); await vi.advanceTimersByTimeAsync(0);
    const tree = s.render();
    expect(hosted.calls.start).toBe(0);
    expect(all(tree, node => node.type === "section")[0]!.props["aria-label"]).toBe("On-device dictation");
    expect(s.button("Finish and show my words")).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

describe("words as you speak", () => {
  const clipOf = (name: string) => ({ blob: new Blob([name], { type: "audio/webm" }), seconds: 3 });
  function controlled() {
    const waiting = new Map<string, (answer: { ok: true; text: string } | { ok: false }) => void>();
    hosted.answer = async clip => new Promise(resolve => { void clip.blob.text().then(name => waiting.set(name, resolve)); });
    return async (name: string, answer: { ok: true; text: string } | { ok: false }) => { await flush(); waiting.get(name)!(answer); await flush(); };
  }

  it("sends each phrase as it ends and shows the words in order while recording, then puts them in the review box", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => clipOf("c3");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); hosted.onSegment!(clipOf("c2")); await flush();
    expect(hosted.calls.transcribe).toBe(2);
    await reply("c2", { ok: true, text: "New worktop, £600." }); // the second phrase answers first
    expect(all(s.render(), node => node.props["data-testid"] === "words-so-far")).toHaveLength(0);
    await reply("c1", { ok: true, text: "Kitchen." });
    expect(text(all(s.render(), node => node.props["data-testid"] === "words-so-far")[0])).toContain("Kitchen. New worktop, £600.");
    expect(s.button("Finish and show my words")).toBeDefined(); // still recording
    expect(all(s.render(), node => node.type === "textarea")).toHaveLength(0);
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(text(s.render())).toContain("Turning your words into text…");
    await reply("c3", { ok: true, text: "Tiles, £300." });
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £600. Tiles, £300.");
    expect(hosted.calls.transcribe).toBe(3);
  });

  it("a failed phrase shows as missed and does not lose the others", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => clipOf("c3");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); hosted.onSegment!(clipOf("c2")); await flush();
    await reply("c1", { ok: true, text: "Kitchen." });
    await reply("c2", { ok: false });
    await reply("c2", { ok: false }); // the automatic resend fails too
    s.button("Finish and show my words")!.props.onClick(); await flush();
    await reply("c3", { ok: true, text: "Tiles, £300." });
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. (missed a few words) Tiles, £300.");
  });

  it("a quiet phrase is sent like any other, and if it fails twice it is shown as missed, not dropped", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => null;
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!({ ...clipOf("quiet"), heard: false });
    hosted.onSegment!({ ...clipOf("silence"), heard: false });
    hosted.onSegment!(clipOf("c1")); await flush();
    expect(hosted.calls.transcribe).toBe(3);
    await reply("quiet", { ok: true, text: "Soft words." });
    await reply("silence", { ok: false }); await reply("silence", { ok: false });
    await reply("c1", { ok: true, text: "Kitchen." });
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Soft words. (missed a few words) Kitchen.");
  });

  it("a phrase whose recorder failed shows as missed in its place, between phrases and at the end", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => ({ lost: true });
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); hosted.onSegment!({ lost: true }); hosted.onSegment!(clipOf("c3")); await flush();
    expect(hosted.calls.transcribe).toBe(2); // nothing is sent for the lost phrase
    await reply("c1", { ok: true, text: "Kitchen." });
    await reply("c3", { ok: true, text: "Tiles, £300." });
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. (missed a few words) Tiles, £300. (missed a few words)");
    expect(text(s.render())).toContain("Part of the recording failed on this device.");
  });

  it("HS-05: a lost first part does not stop Try again for a later part the speech service failed", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => null;
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!({ lost: true }); hosted.onSegment!(clipOf("c2")); await flush();
    await reply("c2", { ok: false, code: "SPEECH_FAILED" } as never); await reply("c2", { ok: false, code: "SPEECH_FAILED" } as never);
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(text(s.render())).toContain("Code: SPEECH_FAILED");
    s.button("Try again")!.props.onClick(); await flush();
    await reply("c2", { ok: true, text: "Tiles, £300." });
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("(missed a few words) Tiles, £300.");
  });

  it("HS-06: Try again never resends a clip refused for good beside a retryable clip", async () => {
    const waiting = new Map<string, (answer: { ok: true; text: string } | { ok: false; code?: string }) => void>();
    const sent: string[] = [];
    hosted.answer = async clip => new Promise(resolve => { void clip.blob.text().then(name => { sent.push(name); waiting.set(name, resolve); }); });
    const reply = async (name: string, answer: { ok: true; text: string } | { ok: false; code?: string }) => { await flush(); waiting.get(name)!(answer); await flush(); };
    hosted.recording.stop = async () => null;
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); hosted.onSegment!(clipOf("c2")); await flush();
    await reply("c1", { ok: false, code: "DAILY_ALLOWANCE_USED" }); await reply("c1", { ok: false, code: "DAILY_ALLOWANCE_USED" });
    await reply("c2", { ok: false, code: "NETWORK" }); await reply("c2", { ok: false, code: "NETWORK" });
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(text(s.render())).toContain("Code: NETWORK");
    sent.length = 0;
    s.button("Try again")!.props.onClick(); await flush();
    expect(sent).toEqual(["c2"]);
    await reply("c2", { ok: true, text: "Tiles, £300." });
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("(missed a few words) Tiles, £300.");
    expect(text(s.render())).toContain("Code: DAILY_ALLOWANCE_USED");
  });

  it("HS-06: a failed retry shows the kept clip's real error instead of an earlier lost part's RECORDING_FAILED", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => null;
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!({ lost: true }); hosted.onSegment!(clipOf("c2")); await flush();
    await reply("c2", { ok: false, code: "SPEECH_FAILED" } as never); await reply("c2", { ok: false, code: "SPEECH_FAILED" } as never);
    s.button("Finish and show my words")!.props.onClick(); await flush();
    s.button("Try again")!.props.onClick(); await flush();
    await reply("c2", { ok: false, code: "UNAUTHENTICATED" } as never);
    const view = text(s.render());
    expect(view).toContain("Your practice session has ended. Reload the page to start again.");
    expect(view).toContain("Code: UNAUTHENTICATED");
    expect(view).not.toContain("RECORDING_FAILED");
    expect(view).not.toContain("Part of the recording failed on this device.");
    expect(view).toContain(LOCAL_NOTICE);
  });

  it("HS-04: Cancel while recording a second hosted take keeps edits made in the review box", async () => {
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    all(s.render(), node => node.type === "textarea")[0]!.props.onChange({ target: { value: "Kitchen. New worktop, £650." } });
    s.button("Cancel dictation")!.props.onClick(); await flush();
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £650.");
    expect(hosted.calls.transcribe).toBe(1);
    s.button("Use these words")!.props.onClick();
    expect(s.onUse).toHaveBeenCalledWith("Kitchen. New worktop, £650.", "Kitchen. New worktop, £600.", "hosted");
  });

  it("HS-04: Use these words is disabled and keeps a pending clip waiting after the time limit", async () => {
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
    hosted.result = { ok: true, text: "Bathroom, retile." };
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onLimit!(); await flush();
    const useButton = s.button("Use these words")!;
    expect(useButton.props.disabled).toBe(true);
    useButton.props.onClick(); await flush();
    expect(s.onUse).not.toHaveBeenCalled();
    expect(s.button("Turn into words")).toBeDefined();
    expect(s.button("Discard recording")).toBeDefined();
    s.button("Turn into words")!.props.onClick(); await flush();
    expect(hosted.calls.transcribe).toBe(2);
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen. New worktop, £600. Bathroom, retile.");
  });

  it("a failed phrase is resent once by itself; if that works, nothing is missed", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => null;
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); await flush();
    await reply("c1", { ok: false });
    await reply("c1", { ok: true, text: "Kitchen." });
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(hosted.calls.transcribe).toBe(2);
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen.");
    expect(text(s.render())).not.toContain("missed");
  });

  it("Cancel drops the take: nothing further is sent and late answers are ignored", async () => {
    const reply = controlled();
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); await flush();
    s.button("Cancel dictation")!.props.onClick(); await flush();
    await reply("c1", { ok: true, text: "Kitchen." });
    expect(hosted.calls.transcribe).toBe(1);
    expect(all(s.render(), node => node.props["data-testid"] === "words-so-far")).toHaveLength(0);
    expect(all(s.render(), node => node.type === "textarea")).toHaveLength(0);
  });

  it("Discard at the time limit sends nothing further but keeps the phrases already turned into words", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => clipOf("last");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); await flush();
    await reply("c1", { ok: true, text: "Kitchen." });
    hosted.onLimit!(); await flush();
    expect(s.button("Use these words")).toBeUndefined();
    s.button("Discard recording")!.props.onClick(); await flush();
    expect(hosted.calls.transcribe).toBe(1);
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen.");
  });

  it("after Discard at the time limit, earlier phrases still being turned into words are waited for, not dropped by a new take", async () => {
    const reply = controlled();
    hosted.recording.stop = async () => clipOf("last");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipOf("c1")); await flush(); // no answer yet
    hosted.onLimit!(); await flush();
    s.button("Discard recording")!.props.onClick(); await flush();
    s.button("Talk through a quote")?.props.onClick(); await flush(); // the screen is still busy: no new take starts
    expect(hosted.calls.start).toBe(1);
    await reply("c1", { ok: true, text: "Kitchen." });
    expect(all(s.render(), node => node.type === "textarea")[0]!.props.value).toBe("Kitchen.");
  });

  it("Use these words is disabled while a take is recording", async () => {
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush(); // words land in the box
    s.button("Talk through a quote")!.props.onClick(); await flush();
    expect(s.button("Use these words")!.props.disabled).toBe(true);
  });
});

describe("Q134: unsure figure words follow the words into the review box", () => {
  const clipNamed = (name: string) => ({ blob: new Blob([name], { type: "audio/webm" }), seconds: 3 });
  const say = (answers: Record<string, { ok: true; text: string; unsure?: { start: number; end: number }[] }>) => {
    hosted.answer = async clip => (answers[await clip.blob.text()] ?? { ok: false }) as { ok: true; text: string };
  };
  const box = (s: ReturnType<typeof solo>) => all(s.render(), node => node.type === "textarea")[0]!;

  it("places each phrase's spans in the joined words and passes them on Use", async () => {
    say({ c1: { ok: true, text: "Kitchen.", unsure: [] }, c2: { ok: true, text: "Fit fifty sockets.", unsure: [{ start: 4, end: 9 }] } });
    hosted.recording.stop = async () => clipNamed("c2");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    hosted.onSegment!(clipNamed("c1")); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(box(s).props.value).toBe("Kitchen. Fit fifty sockets.");
    s.button("Use these words")!.props.onClick();
    const [words, , method, unsure] = s.onUse.mock.calls[0]!;
    expect(method).toBe("hosted");
    expect(unsure.map((span: { start: number; end: number }) => words.slice(span.start, span.end))).toEqual(["fifty"]);
  });

  it("an edit before a span moves it, an edit inside it drops it, and a later clip keeps it", async () => {
    say({ a: { ok: true, text: "Fit fifty sockets.", unsure: [{ start: 4, end: 9 }] }, b: { ok: true, text: "Paint, £300.", unsure: [] } });
    hosted.recording.stop = async () => clipNamed("a");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
    box(s).props.onChange({ target: { value: "Kitchen. Fit fifty sockets." } });
    hosted.recording.stop = async () => clipNamed("b");
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
    expect(box(s).props.value).toBe("Kitchen. Fit fifty sockets. Paint, £300.");
    s.button("Use these words")!.props.onClick();
    let [words, , , unsure] = s.onUse.mock.calls[0]!;
    expect(unsure.map((span: { start: number; end: number }) => words.slice(span.start, span.end))).toEqual(["fifty"]);
    box(s).props.onChange({ target: { value: "Kitchen. Fit fifteen sockets. Paint, £300." } });
    s.button("Use these words")!.props.onClick();
    [words, , , unsure] = s.onUse.mock.calls[1]!;
    expect(words).toBe("Kitchen. Fit fifteen sockets. Paint, £300.");
    expect(unsure).toBeUndefined(); // the builder changed the word: no question
  });

  it("undoing an edit back to the same words gets no spans back that were not there (they are only ever dropped)", async () => {
    say({ a: { ok: true, text: "Fit fifty sockets.", unsure: [{ start: 4, end: 9 }] } });
    hosted.recording.stop = async () => clipNamed("a");
    const s = solo();
    s.render(); await flush();
    s.button("Talk through a quote")!.props.onClick(); await flush();
    s.button("Finish and show my words")!.props.onClick(); await flush();
    box(s).props.onChange({ target: { value: "Fit fifty-five sockets." } });
    box(s).props.onChange({ target: { value: "Fit fifty sockets." } });
    s.button("Use these words")!.props.onClick();
    const [words, , , unsure] = s.onUse.mock.calls[0]!;
    expect(words).toBe("Fit fifty sockets.");
    expect(unsure?.map((span: { start: number; end: number }) => words.slice(span.start, span.end)) ?? []).toEqual(unsure ? ["fifty"] : []);
  });
});

it.each([false, true])("CW-19: the designed control uses the same bottom actions and typed fallback (hosted=%s)", async hostedSpeech => {
  const onUse = vi.fn(), focus = vi.fn();
  let callbacks!: Parameters<import("./local-dictation").LocalSpeechAdapter["start"]>[0];
  if (!hostedSpeech) vi.stubGlobal("window", { __JOBGUARD_SPEECH_ADAPTER__: {
    configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
    available: async () => "installed", install: async () => true,
    start: (next: typeof callbacks) => { callbacks = next; return { stop: () => callbacks.end(), cancel: () => {} }; },
  } });
  const getElementById = vi.fn(() => ({ focus }));
  vi.stubGlobal("document", { getElementById });
  const render = () => { hooks.render("cw19"); return LocalDictation({ designed: true, hostedSpeech, typedInputId: "work-input", submitLabel: hostedSpeech ? "Make my draft" : "Add proposed variation", onUse }); };
  const button = (label: string) => all(render(), node => node.type === "button" && text(node.props.children) === label)[0]!;
  render(); await flush();
  button("Type it instead").props.onClick();
  expect(getElementById).toHaveBeenCalledWith("work-input"); expect(focus).toHaveBeenCalledOnce();
  expect(button("Say the work").props.style.minHeight).toBe(48);
  button("Say the work").props.onClick(); await flush();
  if (!hostedSpeech) {
    callbacks.final("Fit a rail", "phrase-1");
    expect(button("Use these words").props.disabled).toBe(true);
  }
  expect(button("Type it instead").props.disabled).toBe(true);
  const finish = button("Finish and show my words");
  expect(finish.props.style.minHeight).toBe(48);
  expect(all(render(), node => node.type === "button").at(-1)?.props.children).toBe("Finish and show my words");
  expect(onUse).not.toHaveBeenCalled();
  finish.props.onClick(); await flush();
  const words = all(render(), node => node.type === "textarea")[0]!;
  const raw = hostedSpeech ? hosted.result.ok && hosted.result.text : "Fit a rail";
  expect(words.props.value).toBe(raw);
  words.props.onChange({ target: { value: "Fit a new rail" } });
  expect(button("Use these words").props.style.minHeight).toBe(48);
  button("Use these words").props.onClick();
  expect(onUse).toHaveBeenCalledWith("Fit a new rail", raw, ...(hostedSpeech ? ["hosted"] : []));
  expect(hosted.calls.start).toBe(hostedSpeech ? 1 : 0);
  expect(hosted.calls.probe).toBe(hostedSpeech ? 2 : 0);
});
