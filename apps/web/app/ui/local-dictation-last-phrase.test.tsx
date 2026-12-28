import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// H1 AG-12 (DK-06 / DK-07, #1375 desktop Codex 7638419892 + 7643302912). Same minimal hooks harness as
// hosted-dictation.test.tsx: the real component is rendered as a function and its handlers are pressed.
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
import { LAST_PHRASE_MISSING, LAST_PHRASE_WAIT_MS, LocalDictation, type LocalSpeechAdapter } from "./local-dictation";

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
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function speech() {
  let callbacks!: Parameters<LocalSpeechAdapter["start"]>[0];
  const stop = vi.fn(), cancel = vi.fn();
  const adapter: LocalSpeechAdapter = {
    configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
    available: async () => "installed", install: async () => true,
    start: vi.fn(next => { callbacks = next; return { stop, cancel }; }),
  };
  vi.stubGlobal("window", { __JOBGUARD_SPEECH_ADAPTER__: adapter });
  return { adapter, stop, cancel, callbacks: () => callbacks };
}
function solo() {
  const onUse = vi.fn(), onPending = vi.fn();
  let hidden = false, busy = false;
  const render = () => { hooks.render("solo"); return LocalDictation({ onUse, onPending, submitLabel: "Add proposed variation", startLabel: "Say the extra", hidden, applyDisabled: busy }); };
  const button = (label: string) => all(render(), node => node.type === "button" && text(node.props.children) === label)[0];
  const words = () => all(render(), node => node.type === "textarea")[0]?.props.value as string | undefined;
  return { render, button, words, onUse, onPending, hide(value: boolean) { hidden = value; render(); }, busy(value: boolean) { busy = value; render(); } };
}

beforeEach(() => { hooks.reset(); vi.stubGlobal("React", React); });
afterEach(() => { hooks.cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("DK-06: after Stop, Use waits for the last phrase, so a phrase still being recognised is never dropped", async () => {
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  d.button("Stop listening")!.props.onClick();
  expect(s.stop).toHaveBeenCalledTimes(1);
  expect(text(d.render())).toContain("Finishing your last words…");
  expect(d.button("Stop listening")).toBeUndefined();
  expect(d.button("Use these words")!.props.disabled).toBe(true);
  d.button("Use these words")!.props.onClick();
  expect(d.onUse).not.toHaveBeenCalled();
  expect(s.cancel).not.toHaveBeenCalled();
  // The delayed last phrase lands, then the recogniser ends.
  s.callbacks().final("and move the socket", "two");
  s.callbacks().end();
  expect(text(d.render())).not.toContain("Finishing your last words…");
  expect(d.button("Use these words")!.props.disabled).toBe(false);
  d.button("Use these words")!.props.onClick();
  expect(d.onUse).toHaveBeenCalledExactlyOnceWith("Fit the rail and move the socket", "Fit the rail and move the socket");
});

it("DK-06 (#1609 VOICE-1): Use while still listening finishes the take first, then uses the words with the last phrase", async () => {
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  expect(d.button("Use these words")!.props.disabled).toBe(false);
  d.button("Use these words")!.props.onClick();
  expect(s.stop).toHaveBeenCalledTimes(1);
  expect(s.cancel).not.toHaveBeenCalled();
  expect(d.onUse).not.toHaveBeenCalled();
  expect(text(d.render())).toContain("Finishing your last words…");
  s.callbacks().final("and move the socket", "two");
  s.callbacks().end();
  d.render();
  expect(d.onUse).toHaveBeenCalledExactlyOnceWith("Fit the rail and move the socket", "Fit the rail and move the socket");
  d.render();
  expect(d.onUse).toHaveBeenCalledTimes(1);
});

it("DK-06 (#1609 Codex P2 7881715372): a form that turns busy while the last phrase finishes keeps the words waiting", async () => {
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  d.button("Use these words")!.props.onClick();
  d.busy(true);
  s.callbacks().end();
  d.render();
  expect(d.onUse).not.toHaveBeenCalled();
  expect(d.onPending).toHaveBeenLastCalledWith(true);
  d.busy(false);
  expect(d.words()).toBe("Fit the rail");
  d.button("Use these words")!.props.onClick();
  expect(d.onUse).toHaveBeenCalledExactlyOnceWith("Fit the rail", "Fit the rail");
});

it("DK-06: Use while listening that ends at the backstop leaves the words to check instead of using them", async () => {
  vi.useFakeTimers();
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  d.button("Use these words")!.props.onClick();
  vi.advanceTimersByTime(LAST_PHRASE_WAIT_MS);
  expect(text(d.render())).toContain(LAST_PHRASE_MISSING);
  d.render();
  expect(d.onUse).not.toHaveBeenCalled();
  expect(d.words()).toBe("Fit the rail");
});

it("DK-06 (#1609 Codex P2): the wait outlasts the on-device adapter's 10 s drain, so a slow last phrase still lands", async () => {
  vi.useFakeTimers();
  expect(LAST_PHRASE_WAIT_MS).toBeGreaterThan(10_000);
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  d.button("Stop listening")!.props.onClick();
  vi.advanceTimersByTime(10_000);
  s.callbacks().final("and move the socket", "two");
  s.callbacks().end();
  expect(s.cancel).not.toHaveBeenCalled();
  expect(d.words()).toBe("Fit the rail and move the socket");
  expect(text(d.render())).not.toContain(LAST_PHRASE_MISSING);
  vi.advanceTimersByTime(LAST_PHRASE_WAIT_MS);
  expect(text(d.render())).not.toContain(LAST_PHRASE_MISSING);
});
it("DK-06: a recogniser that never ends after Stop is closed after a short wait, keeping the words heard", async () => {
  vi.useFakeTimers();
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  d.button("Stop listening")!.props.onClick();
  vi.advanceTimersByTime(LAST_PHRASE_WAIT_MS - 1);
  expect(d.button("Use these words")!.props.disabled).toBe(true);
  vi.advanceTimersByTime(1);
  expect(s.cancel).toHaveBeenCalledTimes(1);
  expect(d.button("Use these words")!.props.disabled).toBe(false);
  expect(d.words()).toBe("Fit the rail");
  // #1609 desktop Codex P2: the builder is told the end may be missing, not shown the words as if complete.
  expect(text(d.render())).toContain(LAST_PHRASE_MISSING);
  // A late end from the closed session changes nothing.
  s.callbacks().final("stray", "late");
  expect(d.words()).toBe("Fit the rail");
});

it("DK-07: hiding the dictation stops the microphone but keeps the words, and they still wait to be used", async () => {
  const s = speech(), d = solo();
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  s.callbacks().final("Fit the rail", "one");
  d.hide(true);
  expect(s.stop).toHaveBeenCalledTimes(1);
  expect(s.cancel).not.toHaveBeenCalled();
  s.callbacks().final("and move the socket", "two");
  s.callbacks().end();
  d.hide(false);
  expect(d.words()).toBe("Fit the rail and move the socket");
  expect(d.onPending).toHaveBeenLastCalledWith(true);
  expect(d.button("Say the extra")!.props.disabled).toBe(false);
  d.button("Use these words")!.props.onClick();
  expect(d.onUse).toHaveBeenCalledExactlyOnceWith("Fit the rail and move the socket", "Fit the rail and move the socket");
  d.render();
  expect(d.onPending).toHaveBeenLastCalledWith(false);
});

it("DK-07: hiding while the microphone is getting ready cancels the start, so nothing listens while hidden", async () => {
  const s = speech(), d = solo();
  let finish!: (ok: boolean) => void;
  s.adapter.available = async () => "downloadable";
  s.adapter.install = () => new Promise<boolean>(resolve => { finish = resolve; });
  d.render(); await flush();
  d.button("Say the extra")!.props.onClick(); await flush();
  expect(text(d.render())).toContain("Getting the microphone ready…");
  d.hide(true);
  finish(true); await flush();
  expect(s.adapter.start).not.toHaveBeenCalled();
  expect(text(d.render())).not.toContain("Getting the microphone ready…");
});
