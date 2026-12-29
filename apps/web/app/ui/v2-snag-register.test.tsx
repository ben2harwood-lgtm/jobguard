import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// Codex outside review BA4 P2: the one-person rule is screen-only, so prove it on the screen itself. The register's crew
// list decides "on its own"; a lone builder can check their own fix, a builder with crew can't but can pick someone else.
// Hooks run outside React here: each component instance gets its own slots, so the screen and its card keep their state.
const hooks = vi.hoisted(() => {
  type Slot = { value?: unknown; current?: unknown; deps?: readonly unknown[] };
  const make = () => ({ cursor: 0, slots: [] as Slot[], effects: [] as (() => void)[] });
  let active = make();
  return {
    make, use(h: ReturnType<typeof make>) { active = h; h.cursor = 0; },
    useState(initial: unknown) { const h = active, i = h.cursor++; h.slots[i] ??= { value: initial };
      return [h.slots[i]!.value, (value: unknown) => { h.slots[i]!.value = typeof value === "function" ? (value as (old: unknown) => unknown)(h.slots[i]!.value) : value; }]; },
    useCallback(fn: unknown, deps: readonly unknown[]) { const h = active, i = h.cursor++, old = h.slots[i];
      if (!old?.deps || !deps.every((v, k) => Object.is(v, old.deps![k]))) h.slots[i] = { value: fn, deps }; return h.slots[i]!.value; },
    useEffect(fn: () => void, deps: readonly unknown[]) { const h = active, i = h.cursor++, old = h.slots[i];
      if (!old?.deps || !deps.every((v, k) => Object.is(v, old.deps![k]))) { h.slots[i] = { deps }; h.effects.push(fn); } },
  };
});
vi.mock("react", async original => {
  const actual = await original<typeof React>();
  return { ...actual, useState: hooks.useState, useCallback: hooks.useCallback, useEffect: hooks.useEffect };
});
const { SnagRegisterScreen } = await import("./v2-snag-register");
const { selfCheckNote } = await import("./v2-snag-register-label");

type El = React.ReactElement<Record<string, unknown>>;
const kids = (node: React.ReactNode): El[] => Array.isArray(node) ? node.flatMap(kids)
  : React.isValidElement<Record<string, unknown>>(node) ? [node, ...kids(node.props.children as React.ReactNode)] : [];
const text = (node: React.ReactNode): string => Array.isArray(node) ? node.map(text).join("") : typeof node === "string" || typeof node === "number" ? String(node)
  : React.isValidElement<Record<string, unknown>>(node) ? text(node.props.children as React.ReactNode) : "";
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const jobId = "18000000-0000-4000-8000-000000000001";
const sam = { crewId: "18000000-0000-4000-8000-0000000000c1", name: "Sam Fictional", trade: "decorator" };
const fixedByBuilder = { id: "18000000-0000-4000-8000-0000000000a1", title: "Fictional loose skirting", state: "fixed", owner: null, assigneeLabel: null,
  dueOn: null, overdue: false, revision: 1, photos: [], agreed: null, people: { 1: { kind: "builder" } },
  events: [{ sequence: 1, kind: "fixed", recordedAt: "2026-12-28T10:00:00Z" }] };

// The real screen reads the register; its card (the screen's own child) is then driven with the card's own hooks.
async function open(crew: typeof sam[]) {
  const posts: Record<string, unknown>[] = [];
  const register = { version: "v2-snag-register.v1", environment: "synthetic_demo", jobId, asOf: "2026-12-29T10:00:00Z",
    counts: { open: 0, fixed: 1, checked: 0, overdue: 0, agreed: 0 }, crew, snags: [fixedByBuilder], realExternalActions: 0 };
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") posts.push(JSON.parse(init.body!));
    return { ok: true, status: 200, json: async () => structuredClone(register) };
  }));
  vi.stubGlobal("React", React);
  const screen = hooks.make(), card = hooks.make();
  const renderScreen = () => { hooks.use(screen); const tree = SnagRegisterScreen({ jobId }); const run = screen.effects.splice(0); run.forEach(fn => fn()); return tree; };
  renderScreen(); await tick();
  const element = kids(renderScreen()).find(node => typeof node.type === "function" && node.props.snag)!;
  const render = () => { hooks.use(card); return (element.type as (props: Record<string, unknown>) => React.ReactNode)(element.props); };
  const select = (label: RegExp) => kids(render()).find(node => node.type === "label" && label.test(text(node)))!
    .props.children as React.ReactNode;
  const choose = (label: RegExp, value: string) => {
    const box = kids(select(label)).find(node => node.type === "select")!;
    (box.props.onChange as (event: unknown) => void)({ target: { value } });
  };
  const button = (name: string) => kids(render()).find(node => node.type === "button" && text(node) === name)!;
  return { render, choose, button, posts, crew: element.props.crew };
}

afterEach(() => vi.unstubAllGlobals());

describe("BA4: checking a snag fix on the snag register screen", () => {
  it("a builder on their own checks their own fix, is told so, and the check is sent as the builder", async () => {
    const screen = await open([]);
    expect(screen.crew).toEqual([]);
    expect(text(screen.render())).toContain(selfCheckNote);
    screen.choose(/Who checked it/u, "builder");
    expect(kids(screen.render()).some(node => node.props.role === "alert")).toBe(false);
    expect(screen.button("Mark checked").props.disabled).toBe(false);
    (screen.button("Mark checked").props.onClick as () => void)(); await tick();
    expect(screen.posts.at(-1)).toMatchObject({ version: "v2-snag-event-command.v1", action: "mark_checked", person: { kind: "builder" } });
  });
  it("a builder with crew can't check their own fix, but can choose someone else, who is sent", async () => {
    const screen = await open([sam]);
    screen.choose(/second person/u, "builder");
    const refused = screen.render();
    expect(text(refused)).not.toContain(selfCheckNote);
    expect(kids(refused).some(node => node.props.role === "alert")).toBe(true);
    expect(screen.button("Mark checked").props.disabled).toBe(true);
    screen.choose(/second person/u, sam.crewId);
    expect(kids(screen.render()).some(node => node.props.role === "alert")).toBe(false);
    expect(screen.button("Mark checked").props.disabled).toBe(false);
    (screen.button("Mark checked").props.onClick as () => void)(); await tick();
    expect(screen.posts.at(-1)).toMatchObject({ action: "mark_checked", person: { kind: "crew", crewId: sam.crewId } });
    expect(screen.posts.filter(post => (post.person as { kind?: string } | undefined)?.kind === "builder")).toEqual([]);
  });
});
