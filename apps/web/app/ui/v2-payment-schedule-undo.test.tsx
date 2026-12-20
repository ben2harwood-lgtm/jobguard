// CW-35 follow-up (desktop Codex at 159b6ad8, P2): removing a stage and then a poll showing a different accepted quote
// clears the form; Undo must not put the old quote's stage into the new form. React's hooks are replaced by a tiny
// re-render harness, so the form's own handlers and the 30-second poll run without a browser.
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const hooks = vi.hoisted(() => {
  let cursor = 0, slots: unknown[] = [], pending: (() => void)[] = [];
  const changed = (old: readonly unknown[] | undefined, next: readonly unknown[]) => !old || next.some((v, i) => !Object.is(v, old[i]));
  return {
    render() { cursor = 0; },
    effects() { pending.splice(0).forEach(fn => fn()); },
    reset() { slots = []; pending = []; cursor = 0; },
    useState(initial: unknown) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial; return [slots[i], (v: unknown) => { slots[i] = typeof v === "function" ? (v as (x: unknown) => unknown)(slots[i]) : v; }]; },
    useRef(initial: unknown) { const i = cursor++; return (slots[i] ??= { current: initial }); },
    useCallback(fn: unknown, deps: readonly unknown[]) { const i = cursor++, old = slots[i] as { deps: readonly unknown[]; fn: unknown } | undefined; if (changed(old?.deps, deps)) slots[i] = { deps, fn }; return (slots[i] as { fn: unknown }).fn; },
    useEffect(fn: () => void | (() => void), deps: readonly unknown[]) { const i = cursor++, old = slots[i] as readonly unknown[] | undefined; if (changed(old, deps)) { slots[i] = deps; pending.push(() => { fn(); }); } },
  };
});
vi.mock("react", async importOriginal => {
  const real = await importOriginal<typeof import("react")>();
  const patched = { ...real, useState: hooks.useState, useRef: hooks.useRef, useCallback: hooks.useCallback, useEffect: hooks.useEffect };
  return { ...patched, default: patched };
});
vi.mock("./v2-stage-draft", () => ({ StageDraftCard: () => null }));
import { V2PaymentSchedule } from "./v2-payment-schedule";

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
const all = (node: unknown, out: El[] = []): El[] => {
  if (Array.isArray(node)) node.forEach(child => all(child, out));
  else if (node && typeof node === "object" && "props" in node) { out.push(node as El); all((node as El).props.children, out); }
  return out;
};
const text = (node: unknown): string => Array.isArray(node) ? node.map(text).join("") : typeof node === "string" || typeof node === "number" ? String(node) : node && typeof node === "object" && "props" in node ? text((node as El).props.children) : "";
const view = () => { hooks.render(); const tree = V2PaymentSchedule({ jobId: "11111111-1111-4111-8111-111111111111" }); hooks.effects(); return all(tree); };
const stages = () => view().filter(el => el.type === "fieldset").length;
const press = (label: string) => (view().find(el => el.type === "button" && text(el.props.children) === label)!.props.onClick as () => void)();
const undoBar = () => view().find(el => (el.props as { undo?: unknown }).undo)!.props.undo as { pending: unknown; undo: () => void };
const loaded = (quoteRevisionId: string) => ({ quoteRevisionId, acceptedTotal: "1000.00", schedule: null, tasks: [] });

let revision = "revision-a";
beforeEach(() => {
  hooks.reset();
  revision = "revision-a";
  vi.useFakeTimers();
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => loaded(revision) })));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("a poll that shows another accepted quote ends the Undo, so the old stage never comes back into the new form", async () => {
  view();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(stages()).toBe(3);
  press("Remove last stage");
  expect(stages()).toBe(2);
  expect(undoBar().pending).not.toBeNull();
  revision = "revision-b";
  await vi.advanceTimersByTimeAsync(5_000);
  expect(stages()).toBe(3);
  expect(undoBar().pending).toBeNull();
  undoBar().undo();
  expect(stages()).toBe(3);
});

it("with the same accepted quote, Undo puts the removed stage back", async () => {
  view();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(25_000);
  press("Remove last stage");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(stages()).toBe(2);
  undoBar().undo();
  expect(stages()).toBe(3);
});
