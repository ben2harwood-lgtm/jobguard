// CW-35 follow-up (desktop Codex at 159b6ad8, P2): after "Clear the rest", pasting a new list and then pressing Undo must
// not put the old list back over the new one. React's hooks are replaced by a tiny re-render harness, so the screen's own
// handlers run without a browser.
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
vi.stubGlobal("React", React);
import { CustomerImport } from "./customer-import-screen";

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
const all = (node: unknown, out: El[] = []): El[] => {
  if (Array.isArray(node)) node.forEach(child => all(child, out));
  else if (node && typeof node === "object" && "props" in node) { out.push(node as El); all((node as El).props.children, out); }
  return out;
};
const text = (node: unknown): string => Array.isArray(node) ? node.map(text).join("") : typeof node === "string" || typeof node === "number" ? String(node) : node && typeof node === "object" && "props" in node ? text((node as El).props.children) : "";
const view = () => { hooks.render(); const tree = CustomerImport({ pageSession: "page-1" }); hooks.effects(); return all(tree); };
const button = (label: string) => view().find(el => el.type === "button" && text(el.props.children).includes(label))!;
const box = () => view().find(el => el.type === "textarea")!;

const ready = { status: "ready", line: 2, customer: { name: "Ann Example", type: "person" }, site: null, sameAs: [] };
const open = { status: "open", line: 3, cells: ["?"], reasons: ["No name."] };
const answers = [
  { preview: { ok: true, rows: [ready, open], ignored: [] } },
  { added: [{ line: 2 }], alreadyImported: 0 },
  { preview: { ok: true, rows: [{ ...ready, customer: { name: "Bob New", type: "person" } }], ignored: [] } },
];

beforeEach(() => {
  hooks.reset();
  vi.stubGlobal("React", React);
  vi.useFakeTimers();
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal("crypto", { randomUUID: () => "11111111-1111-4111-8111-111111111111" });
  let call = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => answers[call++] })));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("a new paste or read ends the Undo window, so Undo never brings the old list back", async () => {
  (box().props.onChange as (e: unknown) => void)({ target: { value: "Name\nAnn Example\n?" } });
  await (button("Show what Complete Works reads").props.onClick as () => Promise<void>)();
  await (button("Add 1 customer").props.onClick as () => Promise<void>)();
  (button("Clear the rest").props.onClick as () => void)();
  const undoBar = () => view().find(el => (el.props as { undo?: unknown }).undo)!.props.undo as { pending: unknown; undo: () => void };
  expect(undoBar().pending).not.toBeNull();
  (box().props.onChange as (e: unknown) => void)({ target: { value: "Name\nBob New" } });
  expect(undoBar().pending).toBeNull();
  undoBar().undo();
  expect(box().props.value).toBe("Name\nBob New");
});

it("Undo straight after clearing still puts the list back", async () => {
  (box().props.onChange as (e: unknown) => void)({ target: { value: "Name\nAnn Example\n?" } });
  await (button("Show what Complete Works reads").props.onClick as () => Promise<void>)();
  await (button("Add 1 customer").props.onClick as () => Promise<void>)();
  (button("Clear the rest").props.onClick as () => void)();
  expect(box().props.value).toBe("");
  const bar = view().find(el => (el.props as { undo?: unknown }).undo)!.props.undo as { undo: () => void };
  bar.undo();
  expect(box().props.value).toBe("Name\nAnn Example\n?");
  expect(view().some(el => el.props["data-testid"] === "customer-import-preview")).toBe(true);
});
