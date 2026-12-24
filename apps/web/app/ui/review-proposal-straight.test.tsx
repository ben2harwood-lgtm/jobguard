import { proposalReviewV1 } from "@jobguard/core";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureWorkspaceResponseV1 } from "@jobguard/api/capture-contracts";
import { ReviewProposal, type ReviewCaptureResult } from "./review-proposal";
// CW-26: kept apart from review-proposal.test.tsx, which CW-08 also extends.

// Exercise event handlers with the existing job-sources hook-harness pattern.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: any[] = [], effects: (() => void)[] = [];
  return {
    reset() { cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: any) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value: any) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useMemo(fn: () => unknown) { return fn(); },
    useEffect(fn: () => void, deps: unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old || !deps.every((value, i) => Object.is(value, old[i]))) { slots[index] = deps; effects.push(fn); }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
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
const line = { id: "line", scopeItemId: "scope", origin: "proposal", description: "Protect room", room: "Room", category: "Work", quantity: "1", unit: "item", unitPricePence: 100, disposition: "proposed", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: "Protect the room and doorway." };
const fixture = {
  jobId: "job", reviewId: "review", proposalId: "proposal", status: "draft",
  proposal: { lines: [{ unitPricePence: { value: 100 } }], questions: [] },
  source: { kind: "typed_notes", version: 1, text: line.sourceExcerpt },
  review: { version: "proposal_review_v1", reviewId: "review", proposalId: "proposal", jobId: "job", revision: 3, lines: [line], questions: [] },
} as unknown as ReviewCaptureResult;
beforeEach(() => { hooks.reset(); vi.stubGlobal("React", React); });
afterEach(() => vi.unstubAllGlobals());
function panel(result = fixture) {
  const focus = vi.fn(), scroll = vi.fn();
  const render = (props: Partial<React.ComponentProps<typeof ReviewProposal>> = {}) => {
    hooks.render();
    const tree = ReviewProposal({ result, back: vi.fn(), ...props });
    for (const article of all(tree, node => node.type === "article")) article.props.ref({ querySelector: (selector: string) => selector === "strong" ? { scrollIntoView: scroll } : { focus: () => focus(article.key) } });
    hooks.effects();
    return tree;
  };
  const button = (tree: React.ReactNode, name: string) => all(tree, node => node.type === "button" && (node.props["aria-label"] ?? text(node.props.children)) === name)[0]!;
  return { render, button, focus, scroll };
}
describe("CW-26 one bottom button on the check screen", () => {
  it("shows one full-width 48px button, the nothing-sent line and the old buttons under More, with no disabled Preview", () => {
    const p = panel();
    const tree = p.render({ designed: true, straight: { before: vi.fn(async () => true), step: <div data-testid="step"/> } });
    const main = all(tree, n => n.props["data-testid"] === "straight-quote")[0]!;
    expect(text(main.props.children)).toBe("Looks right, show me the quote");
    expect(main.props.style).toMatchObject({ width: "100%", minHeight: 48 });
    expect(text(all(tree, n => n.props["data-testid"] === "straight-nothing-sent")[0])).toBe("Nothing is sent until you press Send.");
    const more = all(tree, n => n.props["data-testid"] === "straight-more")[0]!;
    expect(all(more, n => n.type === "button").map(b => text(b.props.children))).toEqual(["Save review", "Confirm scope"]);
    expect(all(tree, n => n.type === "button" && text(n.props.children) === "Preview quote")).toHaveLength(0);
    expect(all(tree, n => n.props["data-testid"] === "step")).toHaveLength(1);
  });
  it("keeps today's footer without the prop", () => {
    const p = panel();
    const tree = p.render({ designed: true });
    expect(all(tree, n => n.props["data-testid"] === "straight-quote")).toHaveLength(0);
    expect(p.button(tree, "Preview quote").props.disabled).toBe(true);
  });
  it("stops before saving anything when the customer step says no", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const before = vi.fn(async () => false);
    const p = panel();
    const tree = p.render({ designed: true, straight: { before } });
    all(tree, n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await vi.waitFor(() => expect(before).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetch).not.toHaveBeenCalled();
  });
  it("holds the whole review while the customer details save, and never confirms a price that became unreadable", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    let finish!: (ok: boolean) => void;
    const before = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const p = panel();
    const props = { designed: true, straight: { before } };
    all(p.render(props), n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await vi.waitFor(() => expect(before).toHaveBeenCalledTimes(1));
    const held = p.render(props);
    // Every field and the button are disabled while the details save (so the focused review keeps its editor inert).
    expect(all(held, n => n.type === "fieldset")[0]!.props.disabled).toBe(true);
    expect(all(held, n => n.props["data-testid"] === "straight-quote")[0]!.props.disabled).toBe(true);
    all(held, n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(before).toHaveBeenCalledTimes(1);
    // A price typed into anyway (the stale handler's render) is read again before confirming.
    const price = all(held, n => n.type === "input" && String(n.props["aria-label"] ?? "").startsWith("Price "))[0]!;
    price.props.onChange({ target: { value: "12..5" }, currentTarget: { value: "12..5" } });
    finish(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetch).not.toHaveBeenCalled();
    expect(all(p.render(props), n => n.type === "fieldset")[0]!.props.disabled).toBe(false);
  });
  it("saves the review and confirms the scope, as Confirm scope does, once the customer step is done", async () => {
    const jobId = crypto.randomUUID(), proposalId = crypto.randomUUID(), reviewId = crypto.randomUUID();
    const accepted = { ...line, id: crypto.randomUUID(), scopeItemId: crypto.randomUUID(), disposition: "accepted" as const, unitPricePence: null };
    const result = { version: 1, environment: "synthetic_demo", captureId: crypto.randomUUID(), jobId, proposalId, reviewId, status: "draft",
      source: { kind: "text", text: line.sourceExcerpt, version: 1, acquisition: null, audioByteLength: 0 },
      proposal: { title: "Fictional job", lines: [{ ...accepted, description: { value: accepted.description }, quantity: { value: "1" }, unit: { value: "item" }, unitPricePence: { value: null } }], questions: [] },
      review: { version: "proposal_review_v1", reviewId, proposalId, jobId, revision: 3, lines: [accepted], questions: [] } } as unknown as ReviewCaptureResult;
    const fetch = vi.fn(async (url: string, options: RequestInit) => url.endsWith("/review")
      ? { ok: true, status: 200, json: async () => ({ ...result, review: { ...JSON.parse(options.body as string).review, revision: 4 } }) }
      : { ok: true, status: 200, json: async () => ({ ...result, status: "quoting" }) });
    vi.stubGlobal("fetch", fetch);
    const before = vi.fn(async () => true);
    const p = panel(result);
    all(p.render({ designed: true, straight: { before } }), n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await vi.waitFor(() => expect(fetch.mock.calls.map(call => call[0].split("/").at(-1))).toEqual(["review", "confirm"]));
    expect(before).toHaveBeenCalledTimes(1);
  });
  it("CW-26b: accepts the rows still proposed, saves them accepted and confirms; an open question stops it first", async () => {
    const jobId = crypto.randomUUID(), proposalId = crypto.randomUUID(), reviewId = crypto.randomUUID();
    const proposed = { ...line, id: crypto.randomUUID(), scopeItemId: crypto.randomUUID(), disposition: "proposed" as const, unitPricePence: 18000 };
    const question = { id: crypto.randomUUID(), question: "Confirm disposal", blocking: true, disposition: "unresolved" as const, answer: null };
    const result = { version: 1, environment: "synthetic_demo", captureId: crypto.randomUUID(), jobId, proposalId, reviewId, status: "draft",
      source: { kind: "text", text: line.sourceExcerpt, version: 1, acquisition: null, audioByteLength: 0 },
      proposal: { title: "Fictional job", lines: [{ ...proposed, description: { value: proposed.description }, quantity: { value: "1" }, unit: { value: "item" }, unitPricePence: { value: 18000 } }], questions: [] },
      review: { version: "proposal_review_v1", reviewId, proposalId, jobId, revision: 3, lines: [proposed], questions: [question] } } as unknown as ReviewCaptureResult;
    const bodies: unknown[] = [];
    const fetch = vi.fn(async (url: string, options: RequestInit) => { bodies.push(JSON.parse(options.body as string)); return url.endsWith("/review")
      ? { ok: true, status: 200, json: async () => ({ ...result, review: { ...JSON.parse(options.body as string).review, revision: 4 } }) }
      : { ok: true, status: 200, json: async () => ({ ...result, status: "quoting" }) }; });
    vi.stubGlobal("fetch", fetch);
    const before = vi.fn(async () => true);
    const p = panel(result);
    let tree = p.render({ designed: true, straight: { before } });
    // Nothing would be accepted while a question is open, so the line saying so waits too.
    expect(all(tree, n => n.props["data-testid"] === "straight-accepts")).toHaveLength(0);
    all(tree, n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    expect(before).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    tree = p.render({ designed: true, straight: { before } });
    expect(text(all(tree, n => n.props.role === "alert"))).toContain("Answer these first: Answer: “Confirm disposal”");
    // Answer it, then press again: the row is accepted and the review saved with it accepted, then confirmed.
    all(tree, n => n.props["aria-label"] === "Answer Confirm disposal")[0]!.props.onChange({ target: { value: "Included" } });
    tree = p.render({ designed: true, straight: { before } });
    expect(text(all(tree, n => n.props["data-testid"] === "straight-accepts")[0])).toBe("This also accepts the 1 row above that you haven't accepted yet.");
    all(tree, n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await vi.waitFor(() => expect(fetch.mock.calls.map(call => call[0].split("/").at(-1))).toEqual(["review", "confirm"]));
    expect((bodies[0] as { review: { lines: { disposition: string }[] } }).review.lines.map(l => l.disposition)).toEqual(["accepted"]);
  });
  it("CW-26b: a row edited after the screen was drawn is not accepted by that press", async () => {
    const jobId = crypto.randomUUID(), proposalId = crypto.randomUUID(), reviewId = crypto.randomUUID();
    const proposed = { ...line, id: crypto.randomUUID(), scopeItemId: crypto.randomUUID(), disposition: "proposed" as const, unitPricePence: 18000 };
    const result = { version: 1, environment: "synthetic_demo", captureId: crypto.randomUUID(), jobId, proposalId, reviewId, status: "draft",
      source: { kind: "text", text: line.sourceExcerpt, version: 1, acquisition: null, audioByteLength: 0 },
      proposal: { title: "Fictional job", lines: [{ ...proposed, description: { value: proposed.description }, quantity: { value: "1" }, unit: { value: "item" }, unitPricePence: { value: 18000 } }], questions: [] },
      review: { version: "proposal_review_v1", reviewId, proposalId, jobId, revision: 3, lines: [proposed], questions: [] } } as unknown as ReviewCaptureResult;
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => { bodies.push(JSON.parse(options.body as string)); return { ok: true, status: 200, json: async () => ({ ...result, review: { ...JSON.parse(options.body as string).review, revision: 4 } }) }; }));
    let release!: () => void;
    const before = vi.fn(() => new Promise<boolean>(resolve => { release = () => resolve(true); }));
    const p = panel(result);
    let tree = p.render({ designed: true, straight: { before } });
    all(tree, n => n.props["data-testid"] === "straight-quote")[0]!.props.onClick();
    await vi.waitFor(() => expect(before).toHaveBeenCalled());
    // The description changes while the customer step is saving.
    tree = p.render({ designed: true, straight: { before } });
    all(tree, n => n.props["aria-label"] === `Description ${proposed.description}`)[0]!.props.onChange({ target: { value: "Protect the room twice" } });
    p.render({ designed: true, straight: { before } });
    release();
    await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
    for (const body of bodies) expect((body as { review?: { lines: { disposition: string }[] } }).review?.lines.map(l => l.disposition) ?? ["proposed"]).toEqual(["proposed"]);
  });
});
