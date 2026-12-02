import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureWorkspaceResponseV1 } from "@jobguard/api/capture-contracts";
import { ReviewProposal, type ReviewCaptureResult } from "./review-proposal";
import { onePriceDescription as onePriceWords } from "./review-pricing";
// #1132: one price names each row with its measure; these rows are each "1 item", so the words are the descriptions.
const onePriceDescription = (room: string, descriptions: readonly string[]) => onePriceWords(room, descriptions.map(description => ({ description, quantity: "1", unit: "item" })))!;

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
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
// RT-FIX-24 (V2-SQ-O): the review never saves an unreadable or mismatched price, and is inert while saving.
function rooms(rows: { id: string; description: string; room: string; pence: number | null; quantity?: string; disposition?: string; parents?: string[] }[]): ReviewCaptureResult {
  const jobId = crypto.randomUUID(), proposalId = crypto.randomUUID(), reviewId = crypto.randomUUID();
  const ids = new Map(rows.map(r => [r.id, { id: crypto.randomUUID(), scope: crypto.randomUUID() }]));
  const lines = rows.map(r => ({ ...line, id: ids.get(r.id)!.id, scopeItemId: ids.get(r.id)!.scope, origin: "proposal" as const, description: r.description, room: r.room,
    quantity: r.quantity ?? "1", unitPricePence: r.pence, disposition: (r.disposition ?? "accepted") as "accepted", parentScopeItemIds: (r.parents ?? []).map(key => ids.get(key)!.scope) }));
  return {
    version: 1, environment: "synthetic_demo", captureId: crypto.randomUUID(), jobId, proposalId, reviewId, status: "draft",
    source: { kind: "text", text: line.sourceExcerpt, version: 1, acquisition: null, audioByteLength: 0 },
    proposal: { title: "Fictional job", lines: lines.map(l => ({ ...l, description: { value: l.description }, quantity: { value: l.quantity }, unit: { value: "item" }, unitPricePence: { value: l.unitPricePence }, roomInferred: false })), questions: [] },
    review: { version: "proposal_review_v1", reviewId, proposalId, jobId, revision: 3, lines, questions: [] },
  } as unknown as ReviewCaptureResult;
}
function server(result: ReviewCaptureResult) {
  return vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith("/review")) {
      const command = JSON.parse(options.body as string);
      return { ok: true, status: 200, json: async () => ({ ...result, review: { ...command.review, revision: command.expectedRevision + 1 } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ...result, status: "quoting" }) };
  });
}
const input = (tree: React.ReactNode, label: string) => all(tree, n => n.props["aria-label"] === label)[0]!;
const mode = (p: ReturnType<typeof panel>, room: string, which: "itemised" | "one") =>
  all(p.render(), n => n.type === "input" && n.props.name === `mode-${room}`)[which === "itemised" ? 0 : 1]!.props.onChange();
const alerts = (tree: React.ReactNode) => text(all(tree, n => n.props.role === "alert"));
const dialog = (tree: React.ReactNode) => all(tree, n => n.props.className === "room-confirm")[0];
const sent = (fetch: ReturnType<typeof server>) => fetch.mock.calls.map(call => call[0].split("/").at(-1));
const reviewBody = (fetch: ReturnType<typeof server>, index = 0) => JSON.parse((fetch.mock.calls[index] as unknown as [string, RequestInit])[1].body as string).review;
const countedPence = (lines: { disposition: string; quantity: string | null; unitPricePence: number | null }[]) =>
  lines.filter(l => l.disposition === "accepted" || l.disposition === "proposed").reduce((sum, l) => sum + Number(l.quantity ?? 0) * (l.unitPricePence ?? 0), 0);
function applyRoomPrice(p: ReturnType<typeof panel>, room: string, value: string) {
  mode(p, room, "one");
  input(p.render(), `Room price ${room}`).props.onChange({ target: { value } });
  p.button(p.render(), `Set one price for ${room}`).props.onClick();
  p.button(dialog(p.render())!, "Apply one price").props.onClick();
}

it.each(["12,50", "£", " £ "])("fault 1: an unreadable price %j never replaces the row's last readable price, and Save and Confirm send nothing", async typed => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  input(p.render(), "Price Paint walls").props.onChange({ target: { value: typed } });
  const tree = p.render();
  expect(input(tree, "Price Paint walls").props.value).toBe(typed);
  expect(text(all(tree, n => n.props.role === "alert"))).toContain("Check the price for Paint walls");
  for (const action of ["Save review", "Confirm scope"]) {
    expect(p.button(tree, action).props.disabled).toBe(true);
    p.button(tree, action).props.onClick();
  }
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(text(p.render())).toContain("£200.00");
  // Typing a readable price replaces it; that saves.
  input(p.render(), "Price Paint walls").props.onChange({ target: { value: "210.00" } });
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(reviewBody(fetch).lines[0].unitPricePence).toBe(21000);
});
it("fault 1: clearing the price on purpose saves Price needed", async () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  input(p.render(), "Price Paint walls").props.onChange({ target: { value: "" } });
  expect(p.button(p.render(), "Save review").props.disabled).toBe(false);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(reviewBody(fetch).lines[0].unitPricePence).toBeNull();
});
it("fault 2: while a save is in flight the editor is inert, and a failed save keeps every typed value", async () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000 }]);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const fetch = vi.fn(async () => { await pending; return { ok: false, status: 500, json: async () => ({ code: "TEST_FAILURE" }) }; });
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  input(p.render(), "Price Paint walls").props.onChange({ target: { value: "230.00" } });
  input(p.render(), "Description Paint walls").props.onChange({ target: { value: "Paint walls twice" } });
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const tree = p.render();
  expect(all(tree, n => n.type === "fieldset" && n.props.disabled === true)).toHaveLength(1);
  // Native fieldset disabling makes every control inert while saving (the browser accepts no input there).
  const locked = all(tree, n => n.type === "fieldset" && n.props.disabled === true)[0]!;
  for (const control of all(tree, n => ["input", "select", "textarea", "button"].includes(String(n.type)))) {
    expect(control.props.disabled === true || all(locked, n => n === control).length === 1, `Unlocked ${control.props["aria-label"] ?? text(control)}`).toBe(true);
  }
  release(); await settle();
  const after = p.render();
  expect(all(after, n => n.type === "fieldset" && n.props.disabled === true)).toHaveLength(0);
  expect(text(all(after, n => n.props.role === "alert"))).toContain("could not be saved");
  expect(input(after, "Description Paint walls twice").props.value).toBe("Paint walls twice");
  expect(input(after, "Price Paint walls twice").props.value).toBe("230.00");
  expect(reviewBody(fetch as unknown as ReturnType<typeof server>).lines[0]).toMatchObject({ description: "Paint walls twice", unitPricePence: 23000 });
});
it("fault 3: changing the room price box cancels a pending Apply, and after saving the box shows the applied amount", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 50000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "900" } });
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  expect(dialog(p.render())).toBeDefined();
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "950" } });
  // The dialog's £900 is never applied while the box shows £950: Apply is refused and says why.
  p.button(dialog(p.render())!, "Apply one price").props.onClick();
  expect(dialog(p.render())).toBeUndefined();
  expect(text(all(p.render(), n => n.props["data-testid"] === "room-notice"))).toContain("The room price for Kitchen changed");
  expect(all(p.render(), n => n.props["data-testid"] === "row-origin")).toHaveLength(0);
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  p.button(dialog(p.render())!, "Apply one price").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(countedPence(reviewBody(fetch).lines)).toBe(95000);
  expect(input(p.render(), "Room price Kitchen").props.value).toBe("950.00");
});
it("fault 4 (money P1): a saved £900 room price never confirms £1,800 after an Itemised quantity edit", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 50000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  mode(p, "Kitchen", "itemised");
  input(p.render(), "Quantity Kitchen: Fit units; Paint").props.onChange({ target: { value: "2" } });
  mode(p, "Kitchen", "one");
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(alerts(p.render())).toContain("Scope is not confirmed. Kitchen shows one price of £900.00");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(alerts(p.render())).toContain("Your review was not saved. Kitchen shows one price of £900.00");
  expect(sent(fetch)).toEqual(["review"]);
  for (let i = 0; i < fetch.mock.calls.length; i++) expect(countedPence(reviewBody(fetch, i).lines)).not.toBe(180000);
});
it("fault 4: while Undo is offered the hidden room price is still checked against the rows", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 50000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  expect(all(p.render(), n => n.props["aria-label"] === "Room price Kitchen")).toHaveLength(0);
  input(p.render(), "Quantity Kitchen: Fit units; Paint").props.onChange({ target: { value: "2" } });
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toContain("Kitchen shows one price of £900.00"); }
  expect(fetch).not.toHaveBeenCalled();
});
it("fault 5: a typed but unapplied room price blocks Save and Confirm, names the room, and survives a rename", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 50000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "950" } });
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toContain("The room price for Kitchen is not applied"); }
  expect(fetch).toHaveBeenCalledTimes(1);
  input(p.render(), "Rename Kitchen").props.onChange({ target: { value: "Galley" } });
  p.button(all(p.render(), n => n.type === "section" && n.props["aria-label"] === "Kitchen")[0]!, "Rename").props.onClick();
  const renamed = p.render();
  expect(input(renamed, "Room price Galley").props.value).toBe("950");
  p.button(renamed, "Save review").props.onClick(); await settle();
  expect(alerts(p.render())).toContain("The room price for Galley is not applied");
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).toHaveBeenCalledTimes(1);
  // Applying the shown figure is what saves.
  p.button(p.render(), "Set one price for Galley").props.onClick();
  p.button(dialog(p.render())!, "Apply one price").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(countedPence(reviewBody(fetch, 1).lines)).toBe(95000);
});
it("fault 6 (money P1): a row absorbed by a one price can't be accepted again, so the room never counts £1,100", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  p.button(p.render(), "Accept Paint").props.onClick();
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toContain("‘Paint’ is already inside a combined row"); }
  expect(sent(fetch)).toEqual(["review"]);
  expect(countedPence(reviewBody(fetch).lines)).toBe(90000);
});
it("fault 6: Save and Confirm refuse a review where an absorbed row and its combined row both count", async () => {
  const result = rooms([
    { id: "a", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "b", description: "Paint", room: "Kitchen", pence: 20000, disposition: "accepted" },
    { id: "c", description: "Kitchen: Fit units; Paint", room: "Kitchen", pence: 90000, parents: ["a", "b"] },
  ]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toContain("‘Paint’ is already inside a combined row"); }
  expect(fetch).not.toHaveBeenCalled();
});
it("fault 7: switching to Itemised closes an open one-price dialog, so its Apply can't land later", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 50000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "900" } });
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  const open = dialog(p.render())!;
  mode(p, "Kitchen", "itemised");
  expect(dialog(p.render())).toBeUndefined();
  p.button(open, "Apply one price").props.onClick();
  input(p.render(), "Quantity Fit units").props.onChange({ target: { value: "2" } });
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  for (let i = 0; i < fetch.mock.calls.length; i++) if (sent(fetch)[i] === "review") expect(countedPence(reviewBody(fetch, i).lines)).not.toBe(180000);
  expect(countedPence(reviewBody(fetch).lines)).toBe(100000);
});
it("fault 6 (repair 2): a row absorbed by a one price, then split, can't count again beside the split parts", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  p.button(p.render(), "Split Kitchen: Fit units; Paint").props.onClick();
  for (const part of ["part A", "part B"]) p.button(p.render(), `Accept Kitchen: Fit units; Paint — ${part}`).props.onClick();
  mode(p, "Kitchen", "itemised");
  p.button(p.render(), "Accept Paint").props.onClick();
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toContain("‘Paint’ is already inside a combined row"); }
  expect(sent(fetch)).toEqual(["review"]);
});

// RT-FIX-24 repair 3 (Ben allowed, 30 Nov 14:31): desktop review of 3561cb96, P1-1 to P1-4. Each failed before the fix.
const select = (p: ReturnType<typeof panel>, description: string) =>
  all(p.render(), n => n.props["aria-label"] === `Select ${description} for merge`)[0]!.props.onChange({ target: { checked: true } });
const roomNotice = (tree: React.ReactNode) => text(all(tree, n => n.props["data-testid"] === "room-notice"));
it("P1-1: an absorbed row accepted again can't be merged with its one price, so Confirm never sends £1,100 for £900", async () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000 }, { id: "b", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  mode(p, "Kitchen", "itemised");
  p.button(p.render(), "Accept Paint walls").props.onClick();
  const one = onePriceDescription("Kitchen", ["Paint walls", "Fit units"]);
  select(p, "Paint walls"); select(p, one);
  p.button(p.render(), "Merge selected (2)").props.onClick();
  expect(alerts(p.render())).toMatch(/already counted inside a combined row|Only proposed or accepted rows can be combined/u);
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  for (const index of fetch.mock.calls.keys()) if (sent(fetch)[index] === "review") expect(countedPence(reviewBody(fetch, index).lines)).toBe(90000);
});
it("P1-2: a merge never adds up a row whose typed price can't be read", () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Whole job", pence: 20000 }, { id: "b", description: "Fit door", room: "Whole job", pence: 5000 }]);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  input(p.render(), "Price Paint walls").props.onChange({ target: { value: "12,50" } });
  select(p, "Paint walls"); select(p, "Fit door");
  p.button(p.render(), "Merge selected (2)").props.onClick();
  const tree = p.render();
  expect(alerts(tree)).toContain("Fix the price for ‘Paint walls’ before merging.");
  expect(all(tree, n => n.props["aria-label"] === "Select Paint walls + Fit door for merge")).toHaveLength(0);
  expect(p.button(tree, "Save review").props.disabled).toBe(true);
});
it("P1-3: after a reload a saved one price still checks its amount, and its quantity stays 1", async () => {
  const one = onePriceDescription("Kitchen", ["Paint walls", "Fit units"]);
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "merged" }, { id: "b", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "c", description: one, room: "Kitchen", pence: 90000, parents: ["a", "b"] }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  input(p.render(), `Quantity ${one}`).props.onChange({ target: { value: "2" } });
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(p.render())).toMatch(/is the one price for Kitchen, so its quantity stays 1/u);
  mode(p, "Kitchen", "one");
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(p.render())).toMatch(/Kitchen shows one price of £900\.00, but its rows now come to £1,800\.00/u);
});
it("P1-4: merging rooms never drops a typed or applied room price", () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 30000 }, { id: "b", description: "Tile floor", room: "Kitchen", pence: 20000 }, { id: "c", description: "Paint walls", room: "Lounge", pence: 20000 }]);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  applyRoomPrice(p, "Lounge", "200");
  mode(p, "Lounge", "itemised");
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "950" } });
  input(p.render(), "Merge Kitchen into").props.onChange({ target: { value: "Lounge" } });
  expect(roomNotice(p.render())).toBe("Apply or clear the room price for Kitchen before merging it into Lounge.");
  expect(all(p.render(), n => n.props["data-testid"] === "room-group").map(n => n.props["aria-label"])).toEqual(["Kitchen", "Lounge"]);
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "" } });
  input(p.render(), "Merge Kitchen into").props.onChange({ target: { value: "Lounge" } });
  expect(roomNotice(p.render())).toBe("Kitchen and Lounge both have a room price. Undo or clear one of them before merging.");
  mode(p, "Kitchen", "itemised");
  input(p.render(), "Merge Kitchen into").props.onChange({ target: { value: "Lounge" } });
  expect(roomNotice(p.render())).toBe("Kitchen merged into Lounge.");
});

// RT-FIX-24 repair 4 (Ben allowed, 30 Nov 20:50): desktop review 7290500549 P1-7 to P1-9. Each failed before the fix.
it("P1-7: a saved multi-row one price keeps quantity 1 after a reload even when its description is edited", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(fetch).lines as { description: string; disposition: string; parentScopeItemIds: string[] }[];
  const child = saved.find(line => line.disposition === "accepted")!;
  hooks.reset();
  const reloaded = { ...result, review: { ...result.review!, lines: saved } } as ReviewCaptureResult, again = server(reloaded);
  vi.stubGlobal("fetch", again);
  const q = panel(reloaded);
  input(q.render(), `Description ${child.description}`).props.onChange({ target: { value: "Kitchen work" } });
  input(q.render(), "Quantity Kitchen work").props.onChange({ target: { value: "2" } });
  q.button(q.render(), "Confirm scope").props.onClick(); await settle();
  expect(again).not.toHaveBeenCalled();
  expect(alerts(q.render())).toMatch(/quantity stays 1/u);
});
it("P1-8: a draft where consumed work was accepted again and split is refused on save and confirm", async () => {
  const result = rooms([
    { id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    { id: "b", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "c", description: "Paint walls + Fit units", room: "Kitchen", pence: 90000, parents: ["a", "b"] },
    { id: "d", description: "Paint walls — part A", room: "Kitchen", pence: 10000, parents: ["a"] },
    { id: "e", description: "Paint walls — part B", room: "Kitchen", pence: 10000, parents: ["a"] },
  ]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toMatch(/comes from work already counted inside/u); }
  expect(fetch).not.toHaveBeenCalled();
});
it("P1-9: a room price moves with its mode into a room left itemised, so it is never hidden", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 30000 }, { id: "b", description: "Tile floor", room: "Kitchen", pence: 20000 }, { id: "c", description: "Paint walls", room: "Lounge", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  mode(p, "Lounge", "one"); mode(p, "Lounge", "itemised");
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "950" } });
  input(p.render(), "Merge Kitchen into").props.onChange({ target: { value: "Lounge" } });
  const tree = p.render();
  const shown = all(tree, n => n.props["aria-label"] === "Room price Lounge")[0];
  // Either the merge is refused or the £950 is visible and still unapplied; Save never quietly persists the itemised rows.
  if (shown) expect(shown.props.value).toBe("950");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(p.render())).toMatch(/not applied/u);
});

// Coordinator pre-review of 510ba629c: two rows that share only a split ancestor are a valid quote.
it.each([
  ["A: part A merged with another row, part B accepted", [
    { id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    { id: "d", description: "Paint walls — part A", room: "Kitchen", pence: 10000, disposition: "merged", parents: ["a"] },
    { id: "e", description: "Paint walls — part B", room: "Kitchen", pence: 10000, parents: ["a"] },
    { id: "x", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "m", description: "Paint walls — part A + Fit units", room: "Kitchen", pence: 80000, parents: ["d", "x"] }]],
  ["B: part B moved to the lounge, then one price for the kitchen", [
    { id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    { id: "d", description: "Paint walls — part A", room: "Kitchen", pence: 10000, disposition: "merged", parents: ["a"] },
    { id: "e", description: "Paint walls — part B", room: "Lounge", pence: 10000, parents: ["a"] },
    { id: "x", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "m", description: onePriceDescription("Kitchen", ["Paint walls — part A", "Fit units"]), room: "Kitchen", pence: 90000, parents: ["d", "x"] }]],
] as const)("split siblings may count side by side: %s", async (_name, rows) => {
  const result = rooms(rows.map(row => "parents" in row ? { ...row, parents: [...row.parents] } : { ...row })), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(alerts(p.render())).not.toMatch(/comes from work already counted inside/u);
  expect(sent(fetch)).toEqual(["review"]);
});
it("the deep case is still refused: a combined row of a combined row, with its consumed work accepted again and split", async () => {
  const result = rooms([
    { id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    { id: "b", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "c", description: "Paint walls + Fit units", room: "Kitchen", pence: 90000, disposition: "merged", parents: ["a", "b"] },
    { id: "x", description: "Tile floor", room: "Kitchen", pence: 10000, disposition: "merged" },
    { id: "E", description: "Paint walls + Fit units + Tile floor", room: "Kitchen", pence: 100000, parents: ["c", "x"] },
    { id: "d", description: "Paint walls — part A", room: "Kitchen", pence: 10000, parents: ["a"] },
  ]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(alerts(p.render())).toMatch(/comes from work already counted inside/u);
  expect(fetch).not.toHaveBeenCalled();
});

// RT-FIX-24 repair 5 (Ben allowed, 1 Dec 09:14): desktop review 7292559086 P1-1, P1-2, P2-5, P2-7..P2-10 and split, Accept,
// split again (7303228521). Each failed before the fix.
it("repair 5 P1-1: a combined row above quantity 1 never merges into an inflated price", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000 }, { id: "c", description: "Tile floor", room: "Kitchen", pence: 10000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "900" } });
  // Apply covers all three rows; use two rows only by dismissing the third first.
  p.button(p.render(), "Dismiss Tile floor").props.onClick();
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  p.button(dialog(p.render())!, "Apply one price").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  p.button(p.render(), "Accept Tile floor").props.onClick();
  mode(p, "Kitchen", "itemised");
  const one = onePriceDescription("Kitchen", ["Fit units", "Paint"]);
  input(p.render(), `Quantity ${one}`).props.onChange({ target: { value: "2" } });
  select(p, one); select(p, "Tile floor");
  p.button(p.render(), "Merge selected (2)").props.onClick();
  expect(alerts(p.render())).toMatch(/quantity stays 1/u);
  for (let i = 0; i < fetch.mock.calls.length; i++) expect(countedPence(reviewBody(fetch, i).lines)).not.toBe(190000);
});
it("repair 5 P1-2: a combined row and parts of work inside it never merge into one price", () => {
  const result = rooms([
    { id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    { id: "b", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" },
    { id: "c", description: "Paint walls + Fit units", room: "Kitchen", pence: 90000, parents: ["a", "b"] },
    { id: "d", description: "Paint walls — part A", room: "Kitchen", pence: 10000, parents: ["a"] },
    { id: "e", description: "Paint walls — part B", room: "Kitchen", pence: 10000, parents: ["a"] },
  ]);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  for (const d of ["Paint walls + Fit units", "Paint walls — part A", "Paint walls — part B"]) select(p, d);
  p.button(p.render(), "Merge selected (3)").props.onClick();
  expect(alerts(p.render())).toMatch(/hold the same work/u);
  expect(all(p.render(), n => n.props["aria-label"] === "Select Paint walls + Fit units + Paint walls — part A + Paint walls — part B for merge")).toHaveLength(0);
});
it("repair 5 P2-5: a renamed saved room price still checks the room after reload", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000, disposition: "merged" },
    { id: "c", description: "Kitchen work", room: "Kitchen", pence: 90000, parents: ["a", "b"] }, { id: "d", description: "Fit a door", room: "Kitchen", pence: 10000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  mode(p, "Kitchen", "one");
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(p.render())).toMatch(/Kitchen shows one price of £900\.00/u);
});
it("repair 5 P2-7: a saved room price can be cleared, so two formerly priced rooms can merge", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 30000 }, { id: "b", description: "Paint", room: "Lounge", pence: 20000 }]);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "300"); applyRoomPrice(p, "Lounge", "200");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  input(p.render(), "Merge Kitchen into").props.onChange({ target: { value: "Lounge" } });
  expect(roomNotice(p.render())).toMatch(/both have a room price/u);
  for (const room of ["Kitchen", "Lounge"]) p.button(p.render(), `Clear room price for ${room}`).props.onClick();
  input(p.render(), "Merge Kitchen into").props.onChange({ target: { value: "Lounge" } });
  expect(roomNotice(p.render())).toBe("Kitchen merged into Lounge.");
});
it("repair 5 P2-8: a retired row's price can't be edited", () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Whole job", pence: 20000, disposition: "merged" }, { id: "b", description: "Fit door", room: "Whole job", pence: 5000, disposition: "merged" },
    { id: "c", description: "Paint walls + Fit door", room: "Whole job", pence: 25000, parents: ["a", "b"] }]);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  expect(input(p.render(), "Price Paint walls").props.readOnly).toBe(true);
  expect(input(p.render(), "Price Paint walls + Fit door").props.readOnly).toBe(false);
});
it.each([["1.00", true], ["2", false]] as const)("repair 5 P2-9: a combined row at quantity %s %s", async (quantity, saves) => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000, disposition: "merged" }, { id: "b", description: "Paint", room: "Kitchen", pence: 20000, disposition: "merged" },
    { id: "c", description: "Fit units + Paint", room: "Kitchen", pence: 90000, quantity, parents: ["a", "b"] }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(fetch.mock.calls.length > 0).toBe(saves);
});
it("repair 5 P2-10: an ordinary 100-row itemised quote renders without the pair search", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, description: `Task ${i}`, room: "Whole job", pence: 1000 }));
  const result = rooms(rows);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  const start = performance.now();
  for (let i = 0; i < 5; i++) p.render();
  expect(performance.now() - start).toBeLessThan(1500);
});
it("split, Accept the split row, split again: refused, and a draft with two sets of parts is refused on save", async () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000 }]);
  vi.stubGlobal("fetch", server(result));
  const p = panel(result);
  p.button(p.render(), "Split Paint walls").props.onClick();
  p.button(p.render(), "Accept Paint walls").props.onClick();
  p.button(p.render(), "Split Paint walls").props.onClick();
  expect(alerts(p.render())).toMatch(/already split/u);
  const drafted = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    ...["A", "B", "C", "D"].map(part => ({ id: part, description: `Paint walls — part ${part}`, room: "Kitchen", pence: 10000, parents: ["a"] }))]), fetch = server(drafted);
  hooks.reset(); vi.stubGlobal("fetch", fetch);
  const q = panel(drafted);
  q.button(q.render(), "Save review").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(q.render())).toMatch(/split more than once/u);
});
it("#1132 P1-5 (migration 2108): a single row priced as the room's one price keeps quantity 1 after Save and reload", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(fetch).lines as { description: string; unitPricePence: number; priceBasis?: string }[];
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ unitPricePence: 90000, quantity: "1", priceBasis: "room_total" });
  hooks.reset();
  const reloaded = { ...result, review: { ...result.review!, lines: saved } } as ReviewCaptureResult, again = server(reloaded);
  vi.stubGlobal("fetch", again);
  const q = panel(reloaded);
  input(q.render(), "Quantity Fit units").props.onChange({ target: { value: "2" } });
  q.button(q.render(), "Confirm scope").props.onClick(); await settle();
  expect(again).not.toHaveBeenCalled();
  expect(alerts(q.render())).toMatch(/one price for Kitchen, so its quantity stays 1/u);
});
it("repair 6 P1: a draft's two sets of split parts can't be merged away, and a merged set still counts as parts", async () => {
  const drafted = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    ...["A", "B", "C", "D"].map(part => ({ id: part, description: `Paint walls — part ${part}`, room: "Kitchen", pence: 10000, parents: ["a"] }))]), fetch = server(drafted);
  vi.stubGlobal("fetch", fetch);
  const p = panel(drafted);
  for (const part of ["A", "B", "C", "D"]) input(p.render(), `Select Paint walls — part ${part} for merge`).props.onChange({ target: { checked: true } });
  p.button(p.render(), "Merge selected (4)").props.onClick();
  expect(alerts(p.render())).toMatch(/split more than once/u);
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  // A legacy draft where the four parts were already merged into one £400 row is refused too.
  const merged = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    ...["A", "B", "C", "D"].map(part => ({ id: part, description: `Paint walls — part ${part}`, room: "Kitchen", pence: 10000, parents: ["a"], disposition: "merged" })),
    { id: "m", description: "Paint walls parts", room: "Kitchen", pence: 40000, parents: ["A", "B", "C", "D"] }]), again = server(merged);
  hooks.reset(); vi.stubGlobal("fetch", again);
  const q = panel(merged);
  q.button(q.render(), "Confirm scope").props.onClick(); await settle();
  q.button(q.render(), "Save review").props.onClick(); await settle();
  expect(again).not.toHaveBeenCalled();
  expect(alerts(q.render())).toMatch(/split more than once/u);
});
it("repair 6 P1: one split, its two parts merged back, still saves", async () => {
  const drafted = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    ...["A", "B"].map(part => ({ id: part, description: `Paint walls — part ${part}`, room: "Kitchen", pence: 10000, parents: ["a"], disposition: "merged" })),
    { id: "m", description: "Paint walls parts", room: "Kitchen", pence: 20000, parents: ["A", "B"] }]), fetch = server(drafted);
  vi.stubGlobal("fetch", fetch);
  const p = panel(drafted);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(sent(fetch)).toEqual(["review"]);
});
it("#1165 review P2: a room-priced part split again is a split, so its sibling part is not reported as already counted", async () => {
  const result = rooms([{ id: "x", description: "Paint walls", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  p.button(p.render(), "Split Paint walls").props.onClick();
  for (const part of ["A", "B"]) p.button(p.render(), `Accept Paint walls — part ${part}`).props.onClick();
  p.button(p.render(), "Move Paint walls — part A").props.onClick();
  input(p.render(), "New room name").props.onChange({ target: { value: "Lounge" } });
  p.button(p.render(), "Move to new room").props.onClick();
  applyRoomPrice(p, "Lounge", "300");
  p.button(p.render(), "Split Paint walls — part A").props.onClick();
  for (const part of ["A", "B"]) p.button(p.render(), `Accept Paint walls — part A — part ${part}`).props.onClick();
  input(p.render(), "Price Paint walls — part B").props.onChange({ target: { value: "100" } });
  for (const part of ["A", "B"]) input(p.render(), `Price Paint walls — part A — part ${part}`).props.onChange({ target: { value: "150" } });
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(alerts(p.render())).not.toMatch(/already (?:inside|counted)/u);
  expect(sent(fetch)).toEqual(["review"]);
});
it("#1165 review P2: after reload a single-row room price can be cleared, and the row is then an ordinary item", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(fetch).lines;
  hooks.reset();
  const reloaded = { ...result, review: { ...result.review!, lines: saved } } as ReviewCaptureResult, again = server(reloaded);
  vi.stubGlobal("fetch", again);
  const q = panel(reloaded);
  q.button(q.render(), "Clear room price for Kitchen").props.onClick();
  input(q.render(), "Quantity Fit units").props.onChange({ target: { value: "2" } });
  q.button(q.render(), "Save review").props.onClick(); await settle();
  expect(sent(again)).toEqual(["review"]);
  expect(reviewBody(again).lines[0]).not.toHaveProperty("priceBasis");
});
it("repair 7 P1: accepting then dismissing a twice-split parent never lets its merged £400 parts save or confirm", async () => {
  const merged = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "split" },
    ...["A", "B", "C", "D"].map(part => ({ id: part, description: `Paint walls — part ${part}`, room: "Kitchen", pence: 10000, parents: ["a"], disposition: "merged" })),
    { id: "m", description: "Paint walls parts", room: "Kitchen", pence: 40000, parents: ["A", "B", "C", "D"] }]), fetch = server(merged);
  vi.stubGlobal("fetch", fetch);
  const p = panel(merged);
  p.button(p.render(), "Accept Paint walls").props.onClick();
  p.button(p.render(), "Dismiss Paint walls").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(p.render())).toMatch(/split more than once/u);
});
it("repair 8 P1: split, accept the original again, then one room price is refused, never counting the parent and its parts together", async () => {
  const result = rooms([{ id: "a", description: "Paint walls", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  p.button(p.render(), "Split Paint walls").props.onClick();
  for (const part of ["A", "B"]) p.button(p.render(), `Accept Paint walls — part ${part}`).props.onClick();
  p.button(p.render(), "Accept Paint walls").props.onClick();
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "300" } });
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  expect(dialog(p.render())).toBeUndefined();
  expect(roomNotice(p.render())).toMatch(/can’t be one price yet/u);
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
});
it.each(["add", "move"] as const)("#1165 repair 2 P1: after a reload, a row %sed into a £900 one-price room never saves or confirms £1,000", async how => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }, { id: "b", description: "Paint hall", room: "Hallway", pence: 10000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(fetch).lines;
  hooks.reset();
  const reloaded = { ...result, review: { ...result.review!, lines: saved } } as ReviewCaptureResult, again = server(reloaded);
  vi.stubGlobal("fetch", again);
  const q = panel(reloaded);
  if (how === "move") {
    q.button(q.render(), "Move Paint hall").props.onClick();
    q.button(all(q.render(), n => n.props.role === "dialog")[0]!, "Kitchen").props.onClick();
  } else {
    const kitchen = all(q.render(), n => n.type === "section" && n.props["aria-label"] === "Kitchen")[0]!;
    expect(kitchen).toBeDefined();
    q.button(q.render(), "Add omitted line").props.onClick();
    q.button(q.render(), "Move Omitted item").props.onClick();
    q.button(all(q.render(), n => n.props.role === "dialog")[0]!, "Kitchen").props.onClick();
    input(q.render(), "Price Omitted item").props.onChange({ target: { value: "100" } });
  }
  q.button(q.render(), "Save review").props.onClick(); await settle();
  q.button(q.render(), "Confirm scope").props.onClick(); await settle();
  expect(again).not.toHaveBeenCalled();
  expect(alerts(q.render())).toMatch(/Kitchen shows one price of £900\.00/u);
});
it("#1165 review 7309480237 P1: a room price reapplied over an unmarked row moved in keeps its marker, so a later row never saves £1,000", async () => {
  const result = rooms([{ id: "b", description: "Paint hall", room: "Hallway", pence: 10000 }, { id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  hooks.reset();
  const first = { ...result, review: { ...result.review!, lines: reviewBody(fetch).lines } } as ReviewCaptureResult, again = server(first);
  vi.stubGlobal("fetch", again);
  const q = panel(first);
  q.button(q.render(), "Move Paint hall").props.onClick();
  q.button(all(q.render(), n => n.props.role === "dialog")[0]!, "Kitchen").props.onClick();
  applyRoomPrice(q, "Kitchen", "950");
  q.button(q.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(again).lines as { unitPricePence: number | null; disposition: string; priceBasis?: string; parentScopeItemIds: string[] }[];
  const combined = saved.filter(line => line.disposition !== "merged" && line.parentScopeItemIds.length >= 2);
  expect(combined).toHaveLength(1);
  expect(combined[0]).toMatchObject({ unitPricePence: 95000, priceBasis: "room_total" });
  hooks.reset();
  const second = { ...first, review: { ...first.review!, lines: saved } } as ReviewCaptureResult, third = server(second);
  vi.stubGlobal("fetch", third);
  const r = panel(second);
  r.button(r.render(), "Add omitted line").props.onClick();
  r.button(r.render(), "Move Omitted item").props.onClick();
  r.button(all(r.render(), n => n.props.role === "dialog")[0]!, "Kitchen").props.onClick();
  input(r.render(), "Price Omitted item").props.onChange({ target: { value: "50" } });
  r.button(r.render(), "Save review").props.onClick(); await settle();
  r.button(r.render(), "Confirm scope").props.onClick(); await settle();
  expect(third).not.toHaveBeenCalled();
  expect(alerts(r.render())).toMatch(/Kitchen shows one price of £950\.00/u);
});
it("#1165 review 7309480237 P2: after a reload, a saved room price can be changed without switching modes again", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  hooks.reset();
  const reloaded = { ...result, review: { ...result.review!, lines: reviewBody(fetch).lines } } as ReviewCaptureResult, again = server(reloaded);
  vi.stubGlobal("fetch", again);
  const q = panel(reloaded);
  input(q.render(), "Room price Kitchen").props.onChange({ target: { value: "950" } });
  q.button(q.render(), "Set one price for Kitchen").props.onClick();
  q.button(dialog(q.render())!, "Apply one price").props.onClick();
  expect(text(all(q.render(), n => n.props["data-testid"] === "room-notice"))).toContain("Kitchen is now one price of £950.00");
  q.button(q.render(), "Save review").props.onClick(); await settle();
  expect(sent(again)).toEqual(["review"]);
  expect(reviewBody(again).lines[0]).toMatchObject({ unitPricePence: 95000, quantity: "1", priceBasis: "room_total" });
});
it("#1165 desktop review 7310747560 P1: a row holding the room price is never merged away, so the room can't reload as itemised", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Add omitted line").props.onClick();
  p.button(p.render(), "Move Omitted item").props.onClick();
  p.button(all(p.render(), n => n.props.role === "dialog")[0]!, "Kitchen").props.onClick();
  input(p.render(), "Price Omitted item").props.onChange({ target: { value: "0" } });
  for (const name of ["Fit units", "Omitted item"]) input(p.render(), `Select ${name} for merge`).props.onChange({ target: { checked: true } });
  p.button(p.render(), "Merge selected (2)").props.onClick();
  expect(alerts(p.render())).toMatch(/‘Fit units’ holds the room price for Kitchen\. Clear the room price before merging\./u);
  expect(all(p.render(), n => n.props["aria-label"] === "Description Fit units + Omitted item")).toHaveLength(0);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(fetch).lines as { description: string; priceBasis?: string; disposition: string }[];
  expect(saved.find(line => line.description === "Fit units")).toMatchObject({ priceBasis: "room_total", disposition: "accepted" });
});
it("#1165 pre-review 7310943897: room price, save, reload, split, accept both parts: Confirm is sent", async () => {
  const result = rooms([{ id: "a", description: "Fit units", room: "Kitchen", pence: 70000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Kitchen", "900");
  p.button(p.render(), "Save review").props.onClick(); await settle();
  hooks.reset();
  const reloaded = { ...result, review: { ...result.review!, lines: reviewBody(fetch).lines } } as ReviewCaptureResult, again = server(reloaded);
  vi.stubGlobal("fetch", again);
  const q = panel(reloaded);
  q.button(q.render(), "Split Fit units").props.onClick();
  for (const part of ["A", "B"]) {
    q.button(q.render(), `Accept Fit units — part ${part}`).props.onClick();
    input(q.render(), `Price Fit units — part ${part}`).props.onChange({ target: { value: part === "A" ? "500" : "400" } });
  }
  q.button(q.render(), "Confirm scope").props.onClick(); await settle();
  expect(alerts(q.render())).not.toMatch(/without keeping it|clear the room price/iu);
  expect(sent(again)).toContain("confirm");
});
it("#1165 CI (V2-SQ-N): a room priced as one over two rows, switched to Itemised with a row moved in, saves as itemised rows", async () => {
  const result = rooms([{ id: "a", description: "Paint hall", room: "Hallway", pence: 40000 }, { id: "b", description: "Sand hall floor", room: "Hallway", pence: 50000 },
    { id: "c", description: "Tile the floor", room: "Kitchen", pence: 20000 }]), fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  applyRoomPrice(p, "Hallway", "950");
  const hallway = all(p.render(), n => n.type === "section" && n.props["aria-label"] === "Hallway")[0]!;
  all(hallway, n => n.type === "input" && n.props.type === "radio" && n.props.name === "mode-Hallway")[0]!.props.onChange();
  p.button(p.render(), "Move Tile the floor").props.onClick();
  p.button(all(p.render(), n => n.props.role === "dialog")[0]!, "Hallway").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(sent(fetch)).toEqual(["review"]);
  expect((reviewBody(fetch).lines as { priceBasis?: string }[]).some(line => line.priceBasis === "room_total")).toBe(false);
});
it.each([false, true])("#1165 desktop review 7311714811 (money P1): Itemised then One price again never saves without the marker (after reload: %s)", async reloaded => {
  const result = rooms([{ id: "a", description: "Rewire kitchen", room: "Kitchen", pence: 90000 }]);
  if (reloaded) (result.review!.lines[0] as { priceBasis?: string }).priceBasis = "room_total";
  const fetch = server(result);
  vi.stubGlobal("fetch", fetch);
  const p = panel(result);
  if (!reloaded) { applyRoomPrice(p, "Kitchen", "900"); p.button(p.render(), "Save review").props.onClick(); await settle(); }
  const before = fetch.mock.calls.length;
  if (!reloaded) expect((reviewBody(fetch).lines as { priceBasis?: string }[]).some(l => l.priceBasis === "room_total")).toBe(true);
  mode(p, "Kitchen", "itemised");
  mode(p, "Kitchen", "one");
  for (const action of ["Save review", "Confirm scope"]) { p.button(p.render(), action).props.onClick(); await settle(); expect(alerts(p.render())).toContain("The room price for Kitchen is not set"); }
  expect(fetch.mock.calls.length).toBe(before);
  // Setting the price again is what saves, with the marker back on.
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "900" } });
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  p.button(dialog(p.render())!, "Apply one price").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  const saved = reviewBody(fetch, before).lines as { priceBasis?: string; disposition: string; quantity: string | null; unitPricePence: number | null }[];
  expect(saved.some(l => l.priceBasis === "room_total")).toBe(true);
  expect(countedPence(saved)).toBe(90000);
});

// Pre-review of 279571ed1 P1-1: P and Q merged into R, R split, T=[R2,Z,P]. Merging R1 and T would put P in one row twice.
const sharedWork = (last: { id: string; description: string; room: string; pence: number | null; disposition?: string; parents?: string[] }[]) => rooms([
  { id: "p", description: "Paint walls", room: "Kitchen", pence: 20000, disposition: "merged" }, { id: "q", description: "Paint ceiling", room: "Kitchen", pence: 10000, disposition: "merged" },
  { id: "r", description: "Paint walls + Paint ceiling", room: "Kitchen", pence: 30000, disposition: "split", parents: ["p", "q"] },
  { id: "r2", description: "Paint walls + Paint ceiling — part B", room: "Kitchen", pence: 15000, disposition: "merged", parents: ["r"] },
  { id: "z", description: "Fit shelf", room: "Kitchen", pence: 5000, disposition: "merged" }, ...last]);
it("pre-review of 279571ed1 P1-1: Merge never makes one row that holds the same work twice", async () => {
  const drafted = sharedWork([{ id: "r1", description: "Paint walls + Paint ceiling — part A", room: "Kitchen", pence: 15000, parents: ["r"] },
    { id: "t", description: "Part B + Fit shelf + Paint walls", room: "Kitchen", pence: 40000, parents: ["r2", "z", "p"] }]), fetch = server(drafted);
  vi.stubGlobal("fetch", fetch);
  const p = panel(drafted);
  for (const row of ["Paint walls + Paint ceiling — part A", "Part B + Fit shelf + Paint walls"]) input(p.render(), `Select ${row} for merge`).props.onChange({ target: { checked: true } });
  p.button(p.render(), "Merge selected (2)").props.onClick();
  expect(alerts(p.render())).toMatch(/hold the same work, so merging them would count it twice/u);
  expect(all(p.render(), n => n.props["aria-label"] === "Select Paint walls + Paint ceiling — part A + Part B + Fit shelf + Paint walls for merge")).toHaveLength(0);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
});
it("pre-review of 279571ed1 P1-1: a saved row that holds the same work twice is refused, and dismissing it lets Save send", async () => {
  const drafted = sharedWork([{ id: "r1", description: "Paint walls + Paint ceiling — part A", room: "Kitchen", pence: 15000, disposition: "merged", parents: ["r"] },
    { id: "t", description: "Part B + Fit shelf + Paint walls", room: "Kitchen", pence: 40000, disposition: "merged", parents: ["r2", "z", "p"] },
    { id: "m", description: "Everything in the kitchen", room: "Kitchen", pence: 55000, parents: ["r1", "t"] }]), fetch = server(drafted);
  vi.stubGlobal("fetch", fetch);
  const p = panel(drafted);
  p.button(p.render(), "Save review").props.onClick(); await settle();
  p.button(p.render(), "Confirm scope").props.onClick(); await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(alerts(p.render())).toMatch(/‘Everything in the kitchen’ combines rows that already hold the same work, so it counts that work twice\. Dismiss it/u);
  p.button(p.render(), "Dismiss Everything in the kitchen").props.onClick();
  p.button(p.render(), "Save review").props.onClick(); await settle();
  expect(sent(fetch)).toEqual(["review"]);
});
it("pre-review of 279571ed1 P1-2: one price on a room with a 300-split chain is checked without a stall (under five seconds of CPU, about 0.7 s here)", () => {
  const chain: Parameters<typeof rooms>[0] = [{ id: "s0", description: "Paint", room: "Kitchen", pence: 20000, disposition: "split" }];
  for (let i = 1; i <= 300; i++) {
    chain.push({ id: `a${i}`, description: `Paint part A${i}`, room: "Kitchen", pence: 100, parents: [`s${i - 1}`] });
    chain.push({ id: `s${i}`, description: `Paint part B${i}`, room: "Kitchen", pence: 100, disposition: i === 300 ? "accepted" : "split", parents: [`s${i - 1}`] });
  }
  const drafted = rooms(chain); vi.stubGlobal("fetch", server(drafted));
  const p = panel(drafted);
  const start = process.cpuUsage();
  mode(p, "Kitchen", "one");
  input(p.render(), "Room price Kitchen").props.onChange({ target: { value: "900" } });
  p.button(p.render(), "Set one price for Kitchen").props.onClick();
  p.render();
  const used = process.cpuUsage(start); expect((used.user + used.system) / 1000).toBeLessThan(5000);
});
