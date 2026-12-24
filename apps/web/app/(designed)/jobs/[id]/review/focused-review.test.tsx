import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Persistent hook slots, as the site-work card's tests do.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0, effects: [] as Array<() => void | (() => void)>, collecting: true }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    return [hooks.values[slot], (value: unknown) => { hooks.values[slot] = typeof value === "function" ? value(hooks.values[slot]) : value; }];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void | (() => void)) => { if (hooks.collecting) hooks.effects.push(effect); },
}));
import { editorState, FocusedReview, leavesReview, liveChecks, pendingRoomChange, renameRoom, savedChecks, staleRoomPrice, savedConfirmable, summaryFromLabel, totalSummary, withChecks } from "./focused-review";
import { ReviewProposal } from "../../../../ui/review-proposal";
import { Shell } from "../../../designed-ui";

const jobId = "00000000-0000-4000-8000-0000000000a1";
const line = (n: number, room: string, pence: number | null) => ({ id: `00000000-0000-4000-8000-00000000010${n}`, scopeItemId: `00000000-0000-4000-8000-00000000020${n}`,
  description: { value: `Item ${n}` }, quantity: { value: "1" }, unit: { value: null }, unitPricePence: { value: pence }, room, category: "Other", sourceExcerpt: `Item ${n}` });
const capture = { version: 1, environment: "synthetic_demo", captureId: "00000000-0000-4000-8000-0000000000c1", jobId,
  proposalId: "00000000-0000-4000-8000-0000000000d1", reviewId: "00000000-0000-4000-8000-0000000000e1",
  source: { version: 1, kind: "text", text: "Kitchen item one, bathroom item two", acquisition: null, audioByteLength: 0 },
  proposal: { title: "Three rooms", lines: [line(1, "Kitchen", 10000), line(2, "Bathroom", null), line(3, "Hall", 2550)], questions: [] },
  review: null, status: "draft" };

const request = vi.fn<typeof fetch>();
type Node = React.ReactElement<Record<string, unknown>>;
function nodes(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement<{ children?: React.ReactNode }>(tree)) return [];
  return [tree as Node, ...nodes(tree.props.children)];
}
const text = (tree: React.ReactNode): string => Array.isArray(tree) ? tree.map(text).join("")
  : React.isValidElement<{ children?: React.ReactNode }>(tree) ? text(tree.props.children) : tree == null || typeof tree === "boolean" ? "" : String(tree);
function render() { hooks.slot = 0; return FocusedReview({ workspace: null, jobId }); }
async function mount() {
  render(); hooks.collecting = false;
  hooks.effects.forEach(effect => effect());
  await vi.waitFor(() => expect(nodes(render()).some(node => node.type === ReviewProposal)).toBe(true));
}

beforeEach(() => {
  hooks.values = []; hooks.effects = []; hooks.collecting = true; request.mockReset();
  request.mockResolvedValue(Response.json(capture));
  vi.stubGlobal("React", React); vi.stubGlobal("fetch", request);
});
afterEach(() => vi.unstubAllGlobals());

describe("V2-SQ-N focused review screen", () => {
  it("shows only the review, the running total twice and the two links, inside the designed shell", async () => {
    await mount();
    const tree = render();
    expect(tree.type).toBe(Shell);
    expect(tree.props.title).toBe("Three rooms");
    expect(request).toHaveBeenCalledWith(`/api/jobs/${jobId}/proposal`, { cache: "no-store" });
    const all = nodes(tree);
    const reviews = all.filter(node => node.type === ReviewProposal);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.props.result).toEqual(capture);
    // Nothing from the Work page's other sections: every proof, practice and final-account slot is explicitly empty,
    // as the quote editor fills finalAccount and practiceTools with its own panels unless they are null.
    for (const slot of ["proofStage", "beforeProof", "beforeInvoices", "finalAccount", "practiceTools"]) expect(reviews[0]!.props[slot]).toBeNull();
    // The only components on the screen are the shell, the designed review (no legacy wrapper) and the total line.
    const components = new Set(all.map(node => node.type).flatMap(type => typeof type === "function" ? [type.name] : []));
    expect([...components].sort()).toEqual(["ReviewProposal", "Shell", "Summary"]);
    expect(reviews[0]!.props.designed).toBe(true);
    // The total line, once above the review and once below it.
    const order = all.filter(node => node.type === ReviewProposal || (typeof node.type === "function" && node.type.name === "Summary"));
    expect(order.map(node => node.type === ReviewProposal ? "review" : node.props.where)).toEqual(["top", "review", "bottom"]);
    const links = all.filter(node => node.type === "a").map(node => [text(node.props.children as React.ReactNode), node.props.href]);
    expect(links).toEqual([["See the original words", "#focused-review-words"], ["Open the full job", `/jobs/${jobId}/work`]]);
  });

  it("totals the priced rows and counts the rows still needing a price", () => {
    expect(totalSummary(capture as never)).toEqual({ total: "Total so far £125.50", needed: "1 row needs a price", rows: 3 });
    const priced = { ...capture, proposal: { ...capture.proposal, lines: [line(1, "Kitchen", 10000)] } };
    expect(totalSummary(priced as never).needed).toBe("Every row has a price");
  });

  it("keeps a saved review's rows after save, so the total follows the saved prices", async () => {
    await mount();
    const review = nodes(render()).find(node => node.type === ReviewProposal)!;
    const saved = { ...capture, review: { version: "proposal_review_v1", reviewId: capture.reviewId, proposalId: capture.proposalId, jobId, revision: 1,
      lines: capture.proposal.lines.map(l => ({ id: l.id, scopeItemId: l.scopeItemId, origin: "proposal", description: l.description.value, room: l.room,
        category: l.category, quantity: "1", unit: "item", unitPricePence: 5000, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: l.sourceExcerpt })),
      questions: [] } };
    (review.props.onSnapshot as (snapshot: unknown) => void)(saved);
    const summaries = nodes(render()).filter(node => typeof node.type === "function" && node.type.name === "Summary");
    expect(summaries.map(node => node.props.summary)).toEqual([1, 2].map(() =>
      ({ total: "Total so far £150.00", needed: "Every row has a price", rows: 3, unchecked: 0, open: 0, unsaved: false, complete: true })));
  });

  it("reads the review's live total, so unsaved edits show in both summaries", () => {
    expect(summaryFromLabel("Total so far £3,150.00 · complete")).toEqual({ total: "Total so far £3,150.00", needed: "Every row has a price" });
    expect(summaryFromLabel("Total so far £100.00 · incomplete: 1 row needs a price")).toEqual({ total: "Total so far £100.00", needed: "1 row needs a price" });
    expect(summaryFromLabel("Total so far £0.00 · incomplete: 3 rows need a price")).toEqual({ total: "Total so far £0.00", needed: "3 rows need a price" });
    expect(summaryFromLabel("Something else")).toBeNull();
  });

  it("says plainly when the job has no draft, and links to the full job", async () => {
    request.mockResolvedValue(new Response(null, { status: 404 }));
    render(); hooks.collecting = false; hooks.effects.forEach(effect => effect());
    await vi.waitFor(() => expect(nodes(render()).some(node => node.props.title === "This job has no draft to check")).toBe(true));
    expect(nodes(render()).filter(node => node.type === "a").map(node => node.props.href)).toEqual([`/jobs/${jobId}/work`]);
    expect(nodes(render()).some(node => node.type === ReviewProposal)).toBe(false);
  });
  it("stays incomplete while any row is unchecked or a question is open, and says how many", async () => {
    // A fresh draft: every row is still proposed and its questions are unanswered.
    const asked = { ...capture, proposal: { ...capture.proposal, questions: [{ question: { value: "Which tiles?" } }] } };
    expect(savedChecks(asked as never)).toEqual({ unchecked: 3, open: 1 });
    const priced = { total: "Total so far £10.00", needed: "Every row has a price" };
    const none = { unchecked: 0, open: 0 };
    expect(withChecks(priced, none, true, false).complete).toBe(true);
    expect(withChecks(priced, { unchecked: 1, open: 0 }, true, false).complete).toBe(false);
    expect(withChecks(priced, { unchecked: 0, open: 1 }, true, false).complete).toBe(false);
    expect(withChecks(priced, none, false, false).complete).toBe(false);
    expect(withChecks(priced, none, true, true).complete).toBe(false);
    expect(withChecks({ ...priced, needed: "1 row needs a price" }, none, true, false).complete).toBe(false);
    request.mockResolvedValue(Response.json(asked));
    await mount();
    const [top] = nodes(render()).filter(node => typeof node.type === "function" && node.type.name === "Summary");
    expect(top!.props.summary).toMatchObject({ unchecked: 3, open: 1, complete: false });
    const shown = (top!.type as (props: unknown) => React.ReactNode)(top!.props);
    expect(text(shown)).toBe("Total so far £125.50 · incomplete1 row needs a price · 3 rows to check · 1 question to answer");
  });

  it("decides complete with Confirm scope's own rule on the saved review", () => {
    const saved = (lines: object[]) => ({ ...capture, review: { version: "proposal_review_v1", reviewId: capture.reviewId, proposalId: capture.proposalId, jobId, revision: 1,
      lines, questions: [] } }) as never;
    const row = (n: number, fields: object) => ({ id: `00000000-0000-4000-8000-00000000010${n}`, scopeItemId: `00000000-0000-4000-8000-00000000020${n}`, origin: "proposal",
      description: `Item ${n}`, room: "Kitchen", category: "Other", quantity: "1", unit: "item", unitPricePence: 100, disposition: "accepted",
      dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: `Item ${n}`, ...fields });
    expect(savedConfirmable(saved([row(1, {})]))).toBe(true);
    expect(savedConfirmable(capture as never)).toBe(false);
    // Every row dismissed: Confirm scope needs at least one accepted row.
    expect(savedConfirmable(saved([row(1, { disposition: "dismissed", dismissalReason: "Not needed" })]))).toBe(false);
    // A unit over the contract's 40 characters, and an accepted row with no unit.
    expect(savedConfirmable(saved([row(1, { unit: "x".repeat(41) })]))).toBe(false);
    expect(savedConfirmable(saved([row(1, { unit: null })]))).toBe(false);
    // A unit of only spaces saves, but Confirm scope trims it and asks for a unit, so it is not complete either.
    expect(savedConfirmable(saved([row(1, { unit: " " })]))).toBe(false);
  });

  it("SQ-29 review round 2: a saved review with a refused bare amount still on its row is not complete", () => {
    const question = (answer: string, pressed = false) => ({ id: "00000000-0000-4000-8000-0000000000f1", blocking: true, disposition: "answered", answer,
      question: "You said “one hundred” with no pounds. Is that £100 for “Item 1”?", ...(pressed ? { confirmedBy: "button" } : {}) });
    const saved = (answer: string, pence: number, pressed = false) => ({ ...capture, review: { version: "proposal_review_v1", reviewId: capture.reviewId, proposalId: capture.proposalId, jobId, revision: 1,
      lines: [{ id: "00000000-0000-4000-8000-000000000101", scopeItemId: "00000000-0000-4000-8000-000000000201", origin: "proposal", description: "Item 1", room: "Kitchen",
        category: "Other", quantity: "1", unit: "item", unitPricePence: pence, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: "Item 1" }],
      questions: [question(answer, pressed)] } }) as never;
    expect(savedConfirmable(saved("Correct it to £45", 10000))).toBe(false);
    expect(savedConfirmable(saved("Correct it to £45", 4500))).toBe(true);
    // Narrowed after Codex round 5: a typed "yes" is not a confirmation; the confirm button's answer is.
    expect(savedConfirmable(saved("yes", 10000))).toBe(false);
    expect(savedConfirmable(saved("Yes, £100 is right", 10000, true))).toBe(true);
    // CW-02 LATER (b): the button's words typed by hand are not a press.
    expect(savedConfirmable(saved("Yes, £100 is right", 10000))).toBe(false);
  });

  it("reads rows still proposed and empty answers from the review on screen", () => {
    const strong = (value: string) => ({ textContent: value });
    const answer = (value: string) => ({ value });
    const root = { querySelectorAll: (selector: string) => selector.startsWith(".review-line")
      ? [strong("proposed"), strong("accepted"), strong(" proposed ")] : [answer(""), answer("Grey"), answer("  ")] };
    expect(liveChecks(root as never)).toEqual({ unchecked: 2, open: 2 });
  });

  it("shows another workspace's job as not available, before reading its draft", async () => {
    request.mockReset();
    request.mockResolvedValue(Response.json({ job: { id: jobId, tenantId: "00000000-0000-4000-8000-0000000000f1" } }));
    const workspace = { tenantId: "00000000-0000-4000-8000-0000000000f2" } as never;
    hooks.slot = 0; FocusedReview({ workspace, jobId }); hooks.collecting = false;
    hooks.effects.forEach(effect => effect());
    await vi.waitFor(() => { hooks.slot = 0; expect(nodes(FocusedReview({ workspace, jobId })).some(node => node.props.title === "You cannot open this job")).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(`/api/jobs/${jobId}`, { cache: "no-store" });
  });

  it("reads what a save keeps: the fields (not the merge picks), each row's choice and the rooms", () => {
    const input = (label: string, value: string, type = "text", checked = false) => ({ type, value, checked, getAttribute: () => label });
    const strong = (value: string) => ({ textContent: value });
    const state = (price: string, pick: boolean, choice: string, room: string) => editorState({ querySelector: () => null,
      querySelectorAll: (selector: string) => selector.startsWith("input") ? [input("Price Item 1", price), input("Select Item 1 for merge", "", "checkbox", pick)]
        : selector.startsWith(".review-line") ? [strong(choice)] : [strong(room)] } as never);
    const saved = state("100.00", false, "accepted", "Kitchen");
    expect(state("100.00", true, "accepted", "Kitchen")).toBe(saved);
    for (const changed of [state("550", false, "accepted", "Kitchen"), state("100.00", false, "dismissed", "Kitchen"), state("100.00", false, "accepted", "Hall")])
      expect(changed).not.toBe(saved);
  });

  it("counts the header's bell among the shell controls that leave the review", () => {
    const control = (inside: string) => ({ tagName: "BUTTON", getAttribute: () => null,
      closest: (selector: string) => selector.split(", ").includes(inside) ? {} : null }) as unknown as Element;
    const here = "https://fictional.invalid/jobs/1/review";
    expect(leavesReview(control(".rr-notify"), here)).toBe(true);
    expect(leavesReview(control(".rr-navigation"), here)).toBe(true);
    expect(leavesReview(control(".review"), here)).toBe(false);
  });

  describe("leaving with unsaved edits", () => {
    const listeners: Record<string, Array<(event: unknown) => void>> = {};
    const docListeners: Record<string, Array<(event: unknown) => void>> = {};
    const fields: Array<{ type: string; value: string; checked: boolean; getAttribute: (name: string) => string | null }> = [];
    const field = (label: string, value: string) => ({ type: "text", value, checked: false, getAttribute: (name: string) => name === "aria-label" ? label : null });
    const assign = vi.fn();
    const alerts: Array<{ textContent: string }> = [];
    const roomPrices: ReturnType<typeof field>[] = [];
    const renames: ReturnType<typeof field>[] = [];
    const newRooms: ReturnType<typeof field>[] = [];
    const windowListeners: Record<string, Array<(event: unknown) => void>> = {};
    const pushState = vi.fn();
    const back = vi.fn();
    const buttons: Array<{ textContent: string; disabled: boolean }> = [];
    const inside = { closest: () => null };
    const editor = { attributes: new Map<string, string>(), setAttribute(name: string, value: string) { this.attributes.set(name, value); },
      removeAttribute(name: string) { this.attributes.delete(name); }, hasAttribute(name: string) { return this.attributes.has(name); } };
    const add = (into: typeof listeners) => (name: string, fn: (event: unknown) => void) => { (into[name] ??= []).push(fn); };
    const fire = (name: string, event: unknown = { target: { closest: () => null } }) => listeners[name]?.forEach(fn => fn(event));
    beforeEach(() => {
      assign.mockReset(); fields.length = 0; fields.push(field("Price Item 1", "100.00"));
      for (const key of Object.keys(listeners)) delete listeners[key];
      for (const key of Object.keys(docListeners)) delete docListeners[key];
      alerts.length = 0; buttons.length = 0; buttons.push({ textContent: "Save review", disabled: false });
      roomPrices.length = 0; renames.length = 0; newRooms.length = 0; pushState.mockReset(); back.mockReset();
      for (const key of Object.keys(windowListeners)) delete windowListeners[key];
      editor.attributes.clear();
      const root = { querySelector: (selector: string) => selector.includes("running-total") ? { textContent: "Total so far £125.50 · incomplete: 1 row needs a price" }
          : selector === "[data-focused-review-editor]" ? editor
          : selector.includes("Room price ") ? roomPrices.find(box => selector.includes(`"${box.getAttribute("aria-label")}"`)) ?? null : null,
        querySelectorAll: (selector: string) => selector.includes("Room price") ? roomPrices : selector.includes("Rename ") ? renames : selector.includes("Add a room") ? newRooms : selector.includes("New room name") ? [] : selector.startsWith("input") ? fields
          : selector === '[role="alert"]' ? alerts : selector.endsWith(" button") ? buttons : [],
        contains: (node: unknown) => node === inside, addEventListener: add(listeners), removeEventListener: () => undefined };
      Object.assign(editor, { querySelectorAll: root.querySelectorAll });
      vi.stubGlobal("document", { querySelector: () => root, getElementById: () => null, addEventListener: add(docListeners), removeEventListener: () => undefined });
      vi.stubGlobal("window", { addEventListener: add(windowListeners), removeEventListener: () => undefined });
      vi.stubGlobal("history", { state: { tree: "next" }, pushState, back });
      vi.stubGlobal("CSS", { escape: (value: string) => value });
      vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
      vi.stubGlobal("location", { assign, href: `https://fictional.invalid/jobs/${jobId}/review`, pathname: `/jobs/${jobId}/review` });
    });
    async function ready() {
      await mount();
      hooks.effects = []; hooks.collecting = true; render(); hooks.collecting = false;
      hooks.effects.forEach(effect => effect());
    }
    /** Type into the review: nothing renders inside the event, then the screen reads it on the next task. */
    function type(value: string) {
      vi.useFakeTimers();
      try {
        const unsaved = () => (nodes(render()).find(node => typeof node.type === "function" && node.type.name === "Summary")?.props.summary as { unsaved?: boolean } | undefined)?.unsaved;
        const before = unsaved();
        fields[0]!.value = value;
        fire("input");
        expect(unsaved()).toBe(before);
        vi.advanceTimersByTime(0);
      } finally { vi.useRealTimers(); }
    }
    const openFull = () => {
      const link = nodes(render()).find(node => node.type === "a" && node.props.children === "Open the full job")!;
      const prevent = vi.fn();
      (link.props.onClick as (event: unknown) => void)({ preventDefault: prevent });
      return prevent;
    };
    const alert = () => nodes(render()).find(node => node.props.role === "alert")?.props.children;

    it("opens the full job straight away when nothing changed, and Back does the same without saving", async () => {
      await ready();
      expect(openFull()).toHaveBeenCalled();
      expect(assign).toHaveBeenCalledWith(`/jobs/${jobId}/work`);
      assign.mockReset();
      fire("click", { target: { closest: () => null } });
      (nodes(render()).find(node => node.type === ReviewProposal)!.props.back as () => void)();
      expect(assign).toHaveBeenCalledWith(`/jobs/${jobId}/work`);
      expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    });

    it("stays, keeps the edit and says to save first; it never saves for the builder", async () => {
      await ready();
      type("550");
      openFull();
      expect(assign).not.toHaveBeenCalled();
      expect(alert()).toBe("You have unsaved changes. Press Save review first, then open the full job.");
      expect(fields[0]!.value).toBe("550");
      expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
      const [top] = nodes(render()).filter(node => typeof node.type === "function" && node.type.name === "Summary");
      expect(top!.props.summary).toMatchObject({ unsaved: true, complete: false });
      // Typing it back to what was saved clears the warning.
      type("100.00");
      expect(alert()).toBeUndefined();
    });

    it("keeps an edit typed while a save is in flight unsaved, and leaves once what was pressed is saved", async () => {
      await ready();
      type("550");
      const save = { closest: (selector: string) => selector === "button" ? { textContent: "Save review" } : null };
      listeners.click?.forEach(fn => fn({ target: save }));
      type("575");
      const review = nodes(render()).find(node => node.type === ReviewProposal)!;
      (review.props.onSnapshot as (snapshot: unknown) => void)(capture);
      hooks.effects = []; hooks.collecting = true; render(); hooks.collecting = false;
      hooks.effects.forEach(effect => effect());
      openFull();
      expect(assign).not.toHaveBeenCalled();
      // Saving again with nothing typed since makes what shows the saved state.
      listeners.click?.forEach(fn => fn({ target: save }));
      (review.props.onSnapshot as (snapshot: unknown) => void)(capture);
      hooks.effects = []; hooks.collecting = true; render(); hooks.collecting = false;
      hooks.effects.forEach(effect => effect());
      openFull();
      expect(assign).toHaveBeenCalledWith(`/jobs/${jobId}/work`);
    });

    it("CW-26 (Codex P2): holds a reload, Back and leaving while customer details are typed but not saved", async () => {
      // A fresh reply per read: the draft is read again when the screen's effects run, and the customer read follows.
      request.mockImplementation(async input => String(input).endsWith("/parties") ? Response.json({ jobRevision: 1, current: null }) : Response.json(capture));
      await ready();
      const step = () => {
        const proposal = nodes(render()).find(node => node.type === ReviewProposal)!;
        return (proposal.props.straight as { step: React.ReactElement<{ onChange: (form: unknown) => void }> | null }).step;
      };
      await vi.waitFor(() => expect(step()).not.toBeNull());
      const empty = { name: "", email: "", address: "", town: "", postcode: "" };
      step()!.props.onChange({ ...empty, name: "Mrs Example" });
      openFull();
      expect(assign).not.toHaveBeenCalled();
      expect(alert()).toBe("You have typed customer details that aren't saved. Press the button at the bottom to save them, or clear them, then open the full job.");
      const reload = { preventDefault: vi.fn() };
      windowListeners.beforeunload?.forEach(fn => fn(reload));
      expect(reload.preventDefault).toHaveBeenCalled();
      expect(pushState).toHaveBeenCalledTimes(1);
      windowListeners.popstate?.forEach(fn => fn({}));
      expect(pushState).toHaveBeenCalledTimes(2);
      expect(back).not.toHaveBeenCalled();
      // Cleared again: nothing to lose, so leaving and reloading go ahead.
      step()!.props.onChange(empty);
      const clean = { preventDefault: vi.fn() };
      windowListeners.beforeunload?.forEach(fn => fn(clean));
      expect(clean.preventDefault).not.toHaveBeenCalled();
      openFull();
      expect(assign).toHaveBeenCalledWith(`/jobs/${jobId}/work`);
    });
    it("CW-26 (Codex P2): keeps holding an email typed for the quote after the button checks it, until the hand-off", async () => {
      request.mockImplementation(async input => String(input).endsWith("/parties")
        ? Response.json({ jobRevision: 1, current: { customer: { name: "Mrs Example", email: null } } }) : Response.json(capture));
      await ready();
      const proposal = () => nodes(render()).find(node => node.type === ReviewProposal)!;
      const straight = () => proposal().props.straight as { before: () => Promise<boolean>; step: React.ReactElement<{ onChange: (form: unknown) => void }> | null };
      await vi.waitFor(() => expect(straight().step).not.toBeNull());
      const empty = { name: "", email: "", address: "", town: "", postcode: "" };
      straight().step!.props.onChange({ ...empty, email: "mrs.example@fictional.invalid" });
      render();
      // The button checks the email and keeps it for the quote (nothing saved to the job), then confirm stops.
      expect(await straight().before()).toBe(true);
      openFull();
      expect(assign).not.toHaveBeenCalled();
      const reload = { preventDefault: vi.fn() };
      windowListeners.beforeunload?.forEach(fn => fn(reload));
      expect(reload.preventDefault).toHaveBeenCalled();
    });
    it("holds the app's own navigation while edits are unsaved", async () => {
      await ready();
      // The app's rail and bottom bar are buttons that change route, outside this screen.
      const button = (inNav: boolean) => ({ tagName: "BUTTON", closest: (selector: string) => inNav && selector.includes(".rr-navigation") ? {} : null });
      const nav = { closest: (selector: string) => selector === "a[href], button" ? button(true) : null };
      const clean = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: nav };
      docListeners.click?.forEach(fn => fn(clean));
      expect(clean.preventDefault).not.toHaveBeenCalled();
      type("550");
      const dirty = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: nav };
      docListeners.click?.forEach(fn => fn(dirty));
      expect(dirty.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("You have unsaved changes. Press Save review first, then open the full job.");
      // A control on this screen itself is not held.
      const own = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: { closest: () => inside } };
      docListeners.click?.forEach(fn => fn(own));
      expect(own.preventDefault).not.toHaveBeenCalled();
      // Nor are shell controls that keep the review on screen: a panel button (Messages) and a same-page link.
      const link = (href: string) => ({ tagName: "A", getAttribute: () => href, closest: () => null });
      for (const control of [button(false), link("#main")]) {
        const kept = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: { closest: (selector: string) => selector === "a[href], button" ? control : null } };
        docListeners.click?.forEach(fn => fn(kept));
        expect(kept.preventDefault).not.toHaveBeenCalled();
      }
      // A link to another page is held.
      const away = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: { closest: (selector: string) => selector === "a[href], button" ? link("/jobs") : null } };
      docListeners.click?.forEach(fn => fn(away));
      expect(away.preventDefault).toHaveBeenCalled();
    });

    it("guards browser Back and Forward between app routes while edits are unsaved", async () => {
      await ready();
      expect(pushState).not.toHaveBeenCalled();
      type("550");
      // One copy of this entry is pushed, which drops any Forward entry.
      expect(pushState).toHaveBeenCalledTimes(1);
      expect(pushState).toHaveBeenCalledWith({ tree: "next" }, "", `https://fictional.invalid/jobs/${jobId}/review`);
      type("560");
      expect(pushState).toHaveBeenCalledTimes(1);
      // Back lands on the same page: it is pushed again and the screen says to save first.
      windowListeners.popstate?.forEach(fn => fn({}));
      expect(pushState).toHaveBeenCalledTimes(2);
      expect(alert()).toBe("You have unsaved changes. Press Save review first, then open the full job.");
      // Back to what was saved: nothing moves in the history until Back is pressed (a reload stays a reload).
      type("100.00");
      expect(back).not.toHaveBeenCalled();
      expect(pushState).toHaveBeenCalledTimes(2);
      // Then Back off the copy carries on back once, so one press leaves the page.
      windowListeners.popstate?.forEach(fn => fn({}));
      expect(back).toHaveBeenCalledTimes(1);
      expect(pushState).toHaveBeenCalledTimes(2);
      windowListeners.popstate?.forEach(fn => fn({}));
      expect(back).toHaveBeenCalledTimes(1);
    });

    it("counts a room price typed but not applied as unsaved, and stops Save review until it is applied or cleared", async () => {
      await ready();
      roomPrices.push(field("Room price Kitchen", "900"));
      fire("input");
      vi.useFakeTimers(); try { fire("input"); vi.advanceTimersByTime(0); } finally { vi.useRealTimers(); }
      const [top] = nodes(render()).filter(node => typeof node.type === "function" && node.type.name === "Summary");
      expect(top!.props.summary).toMatchObject({ unsaved: true });
      const event = press("Save review");
      expect(event.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A room price above is not applied yet. Press Apply one price, or clear it, then save.");
      openFull();
      expect(assign).not.toHaveBeenCalled();
      roomPrices[0]!.value = "";
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
    });

    it("keeps an applied room price saved when the box shows it again, but a changed amount or an unrenamed name is unsaved", async () => {
      await ready();
      roomPrices.push(field("Room price Kitchen", "900"));
      // Apply one price, pressed in that room's dialog, records the amount it applied: the dialog's own amount.
      const dialog = { getAttribute: (name: string) => name === "aria-label" ? "One price for Kitchen" : null,
        querySelector: (selector: string) => selector === "strong" ? { textContent: "£900.00 for Kitchen" } : null };
      listeners.click?.forEach(fn => fn({ preventDefault: vi.fn(), stopPropagation: vi.fn(), target: {
        closest: (selector: string) => selector === "button" ? { textContent: "Apply one price" } : selector.startsWith('[role="dialog"]') ? dialog : null } }));
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
      expect(pendingRoomChange(document.querySelector("x") as unknown as ParentNode, new Map([["Kitchen", "900"]]))).toBeNull();
      roomPrices[0]!.value = "950";
      expect(pendingRoomChange(document.querySelector("x") as unknown as ParentNode, new Map([["Kitchen", "900"]]))).toBe("price");
      roomPrices[0]!.value = "";
      // A room name typed but not renamed is unsaved, and Save review says to rename it or put it back.
      renames.push(field("Rename Kitchen", "Kitchen diner"));
      const event = press("Save review");
      expect(event.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A room name above is not renamed yet. Press Rename, or put the name back, then save.");
      renames[0]!.value = "Kitchen";
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
    });

    const roomDialog = (room: string, amount: string) => ({ getAttribute: (name: string) => name === "aria-label" ? `One price for ${room}` : null,
      querySelector: (selector: string) => selector === "strong" ? { textContent: `${amount} for ${room}` } : null });
    const kitchenDialog = (amount: string) => roomDialog("Kitchen", amount);
    const pressIn = (label: string, dialog: unknown = null) => {
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: {
        closest: (selector: string) => selector === "button" ? { textContent: label } : selector.startsWith('[role="dialog"]') ? dialog : null } };
      listeners.click?.forEach(fn => fn(event));
      return event;
    };

    it("refuses Apply one price when the box was changed after the dialog opened, so Confirm can't save the old amount (desktop P1 on 99b31afc)", async () => {
      await ready();
      // £900 opened the dialog; the box was then changed to £950 before Apply one price.
      roomPrices.push(field("Room price Kitchen", "950"));
      const apply = pressIn("Apply one price", kitchenDialog("£900.00"));
      expect(apply.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("The room price was changed after it was checked. Press Cancel, then press Apply one price for the new amount.");
      // Nothing was recorded as applied, so Confirm scope pressed straight away is stopped too.
      buttons.push({ textContent: "Confirm scope", disabled: false });
      const confirm = press("Confirm scope");
      expect(confirm.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A room price above is not applied yet. Press Apply one price, or clear it, then save.");
      // The box at the dialog's amount, in any form, applies.
      for (const shown of ["900", "900.00", "£900.00"]) {
        roomPrices[0]!.value = shown;
        expect(pressIn("Apply one price", kitchenDialog("£900.00")).preventDefault).not.toHaveBeenCalled();
      }
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
    });

    it("forgets an applied room price on Undo one price and on a row price typed afterwards (desktop P1 on 99b31afc)", async () => {
      await ready();
      roomPrices.push(field("Room price Kitchen", "900"));
      pressIn("Apply one price", kitchenDialog("£900.00"));
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
      // Undo puts the £100 row back; choosing One price for the room again shows the old £900 in the box.
      pressIn("Undo one price for Kitchen");
      const save = press("Save review");
      expect(save.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A room price above is not applied yet. Press Apply one price, or clear it, then save.");
      pressIn("Apply one price", kitchenDialog("£900.00"));
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
      // A row's own price typed in Kitchen after its room price was applied: Kitchen's price no longer stands, while
      // another room's applied price is kept (desktop P1 on 60a9014e).
      roomPrices.push(field("Room price Bathroom", "300"));
      pressIn("Apply one price", roomDialog("Bathroom", "£300.00"));
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
      const inRoom = (room: string) => ({ target: { getAttribute: (name: string) => name === "aria-label" ? "Price Item 1" : null,
        closest: (selector: string) => selector === "section.room-group" ? { getAttribute: (name: string) => name === "aria-label" ? room : null } : null } });
      fire("input", inRoom("Kitchen"));
      expect(press("Save review").preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A room price above is not applied yet. Press Apply one price, or clear it, then save.");
      // Clearing Kitchen's box itemises it; Bathroom's £300 still stands, so Save goes ahead.
      roomPrices[0]!.value = "";
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
    });

    it("forgets an applied room price on Clear room price, as on Undo (RT-FIX-24 repair 6 P2)", async () => {
      await ready();
      roomPrices.push(field("Room price Kitchen", "900"));
      pressIn("Apply one price", kitchenDialog("£900.00"));
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
      // Clear itemises the room, so £900 is no longer applied: typed again without Apply, Save is stopped.
      pressIn("Clear room price for Kitchen");
      const save = press("Save review");
      expect(save.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A room price above is not applied yet. Press Apply one price, or clear it, then save.");
    });

    it("never matches a spelling the editor refuses: 12,50 is not £1,250 (desktop P1 on 99b31afc)", () => {
      const at = (value: string, applied: string) => pendingRoomChange({ querySelectorAll: (selector: string) =>
        selector.includes("Room price") ? [field("Room price Kitchen", value)] : [] } as unknown as ParentNode, new Map([["Kitchen", applied]]));
      expect(at("12,50", "£1,250.00")).toBe("price");
      expect(at("1250", "£1,250.00")).toBeNull();
      expect(at("1,250.00", "£1,250.00")).toBeNull();
      expect(at("£1,250", "£1,250.00")).toBeNull();
      expect(at("abc", "abc")).toBe("price");
    });

    it("keeps a new room's name typed but not added unsaved, and Save review says to add it (desktop P2 on d9c6d85a)", async () => {
      await ready();
      newRooms.push(field("Add a room", "Utility"));
      const event = press("Save review");
      expect(event.preventDefault).toHaveBeenCalled();
      expect(alert()).toBe("A new room above is not added yet. Press Add room, or clear its name, then save.");
      openFull();
      expect(assign).not.toHaveBeenCalled();
      newRooms[0]!.value = " ";
      expect(press("Save review").preventDefault).not.toHaveBeenCalled();
    });

    const press = (label: string) => {
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), target: { closest: (selector: string) => selector === "button" ? { textContent: label } : null } };
      listeners.click?.forEach(fn => fn(event));
      return event;
    };

    it("stops Save review and Confirm scope while the review marks a price as wrong, so it is never saved as no price", async () => {
      await ready();
      type("12,50");
      alerts.push({ textContent: "Check the price for Item 1: use numbers only" });
      for (const label of ["Save review", "Confirm scope"]) {
        const event = press(label);
        expect(event.stopPropagation).toHaveBeenCalled();
        expect(event.preventDefault).toHaveBeenCalled();
      }
      expect(alert()).toBe("A price above is not a number Complete Works can read. Fix it, or clear it to leave that row without a price, then save.");
      expect(editor.hasAttribute("inert")).toBe(false);
    });

    it("locks the review while a save or confirmation is in flight, and unlocks when its buttons come back", async () => {
      vi.useFakeTimers();
      try {
        await ready();
        for (const label of ["Save review", "Confirm scope"]) {
          const event = press(label);
          expect(event.stopPropagation).not.toHaveBeenCalled();
          expect(editor.hasAttribute("inert")).toBe(true);
          buttons[0]!.disabled = true;
          vi.advanceTimersByTime(0);
          expect(editor.hasAttribute("inert")).toBe(true);
          buttons[0]!.disabled = false;
          fire("click");
          vi.advanceTimersByTime(0);
          expect(editor.hasAttribute("inert")).toBe(false);
        }
        // A press the review does not act on (its buttons never disable) unlocks on the next read.
        press("Save review");
        vi.advanceTimersByTime(0);
        expect(editor.hasAttribute("inert")).toBe(false);
      } finally { vi.useRealTimers(); }
    });
  });

  // Desktop P1 on 80a2df11: renaming a priced room carries its applied price, so the guard follows the rows.
  it("moves a room's applied one price to its new name, and holds a row move typed but not made", () => {
    const nav = { applied: new Map([["Kitchen", "£900.00"]]), covered: new Map<string, string | null>([["Kitchen", "[rows]"]]),
      recover: new Set(["Kitchen"]), renamed: new Set<string>() };
    renameRoom(nav, "Kitchen", "Utility");
    expect([[...nav.applied], [...nav.covered], [...nav.recover], [...nav.renamed]]).toEqual([[["Utility", "£900.00"]], [["Utility", "[rows]"]], ["Utility"], ["Utility"]]);
    renameRoom(nav, "Utility", "");
    renameRoom(nav, "Utility", "Utility");
    expect([...nav.applied.keys()]).toEqual(["Utility"]);
    // Desktop P1s on cbfc159b: a renamed room's price is checked even though the editor reset it to Itemised, until a
    // choice is pressed there; and a room every row moved out of is gone, so its price covers nothing.
    const group = (room: string, itemised: boolean, counted = true) => ({ getAttribute: (name: string) => name === "aria-label" ? room : null,
      querySelector: (selector: string) => !counted ? null : selector.includes("radio") ? { checked: itemised }
        : selector === "fieldset.room-quote" ? {} : null,
      querySelectorAll: () => [] });
    const rooms = (...groups: ReturnType<typeof group>[]) => ({ querySelectorAll: (selector: string) =>
      selector === "section.room-group" ? groups : [] }) as unknown as ParentNode;
    const covered = new Map<string, string | null>([["Utility", "[old rows]"]]);
    expect(staleRoomPrice(rooms(group("Utility", true)), covered, new Set(["Utility"]))).toBe("Utility");
    expect(staleRoomPrice(rooms(group("Utility", true)), covered, new Set())).toBeNull();
    expect(staleRoomPrice(rooms(), covered, new Set(["Utility"]))).toBeNull();
    // Desktop P1 on 3134ded1: a room whose last counted row was dismissed (or moved out of a room made with Add room)
    // still shows, with no pricing choice; its price covers nothing, so it can't block Save. A priced room that still
    // counts rows is checked as before.
    expect(staleRoomPrice(rooms(group("Utility", true, false)), covered, new Set(["Utility"]))).toBeNull();
    expect(staleRoomPrice(rooms(group("Utility", false, false)), covered)).toBeNull();
    expect(staleRoomPrice(rooms(group("Utility", false, false), group("Hall", false)),
      new Map<string, string | null>([["Utility", "[old rows]"], ["Hall", "[old rows]"]]))).toBe("Hall");
    // Desktop P2 on 80a2df11: Move to… with a new room's name typed is a change Save would not keep.
    const moveField = { value: "Utility" };
    const root = { querySelectorAll: (selector: string) => selector === 'input[aria-label="New room name"]' ? [moveField] : [] } as unknown as ParentNode;
    expect(pendingRoomChange(root)).toBe("move");
    moveField.value = " ";
    expect(pendingRoomChange(root)).toBeNull();
  });

  it("hands off to the full job's quote once the scope is confirmed, so pricing and the customer step happen there", async () => {
    // replace, not assign: browser Back must not return to the confirmed review, which would only redirect again.
    const assign = vi.fn();
    vi.stubGlobal("location", { replace: assign });
    await mount();
    const review = nodes(render()).find(node => node.type === ReviewProposal)!;
    (review.props.onSnapshot as (snapshot: unknown) => void)({ ...capture, status: "scoped" });
    hooks.effects = []; hooks.collecting = true;
    const tree = render();
    hooks.collecting = false;
    hooks.effects.forEach(effect => effect());
    expect(assign).toHaveBeenCalledWith(`/jobs/${jobId}/work#quote`);
    const all = nodes(tree);
    expect(all.some(node => node.type === ReviewProposal)).toBe(false);
    expect(all.some(node => node.props.title === "Scope confirmed")).toBe(true);
  });

  for (const status of [401, 403, 404]) it(`shows another firm's job (${status}) with no rows and no total`, async () => {
    request.mockResolvedValue(Response.json({ code: "NOT_FOUND" }, { status }));
    render(); hooks.collecting = false; hooks.effects.forEach(effect => effect());
    const title = status === 404 ? "This job has no draft to check" : "You cannot open this job";
    await vi.waitFor(() => expect(nodes(render()).some(node => node.props.title === title)).toBe(true));
    const all = nodes(render());
    expect(all.some(node => node.type === ReviewProposal)).toBe(false);
    expect(all.some(node => typeof node.type === "function" && node.type.name === "Summary")).toBe(false);
    expect(text(render())).not.toMatch(/£|Total so far/u);
  });
});
