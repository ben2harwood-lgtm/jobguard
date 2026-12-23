import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Empty } from "../../../designed-ui";
import { jobPageFetch } from "../../../../ui/job-page-fetch";
import { renderToStaticMarkup } from "react-dom/server";
import { editCommand, editFields, nextWeekday, notPlannedReason, PLAN_SAVED_EVENT, suggestedNotice, WorkPlan } from "./work-plan";

// Exercise the Plan card's real read handlers with persistent hook slots.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0, effects: [] as Array<() => void | (() => void)>, collecting: true }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = initial;
    return [hooks.values[slot], (value: unknown) => { hooks.values[slot] = typeof value === "function" ? value(hooks.values[slot]) : value; }];
  },
  useRef: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = { current: initial };
    return hooks.values[slot];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void | (() => void)) => { if (hooks.collecting) hooks.effects.push(effect); },
}));

const jobId = "00000000-0000-4000-8000-000000000001";
const planPath = `/api/v2-backend/jobs/${jobId}/work-plan`;
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const task = (key: string, title: string) => ({ key, title, scopeItemId, trade: "Joinery", position: 1,
  durationMinutes: 60, scheduledDate: null as string | null, assignee: null, needsReview: false });
const view = (quoteRevisionId: string, state: "draft" | "accepted" | "live", tasks: ReturnType<typeof task>[]) => ({
  state, tasks, quoteRevisionId, version: 1, acceptanceCancelled: false, unplanned: [],
  changes: { added: [], changed: [], removed: [] },
});
const noQuote = () => Response.json({ code: "QUOTE_REVISION_NOT_FOUND" }, { status: 404 });

let cleanups: Array<() => void> = [];
const request = vi.fn<typeof fetch>();
function render() { hooks.slot = 0; return WorkPlan({ jobId }); }
function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node as React.ReactElement<Record<string, unknown>>, ...elements(node.props.children)];
}
const shown = () => elements(render());
const taskKeys = () => shown().filter(node => node.type === "article").map(node => node.key);
const empty = () => shown().some(node => node.type === Empty);
const switchLive = () => shown().some(node => node.type === "button" && node.props.children === "Switch live");
const planReads = () => request.mock.calls.filter(([url]) => url === planPath).length;
async function mount() {
  render(); hooks.collecting = false;
  cleanups = hooks.effects.map(effect => effect()).filter((cleanup): cleanup is () => void => typeof cleanup === "function");
  await vi.waitFor(() => expect(planReads()).toBe(1));
}
async function quoteSaved(path: string, next: Response) {
  request.mockResolvedValueOnce(Response.json({ saved: true })).mockResolvedValueOnce(next);
  await jobPageFetch(`/api/jobs/${jobId}/${path}`, { method: "POST" });
}

beforeEach(() => {
  hooks.values = []; hooks.effects = []; hooks.collecting = true; request.mockReset();
  vi.stubGlobal("React", React); vi.stubGlobal("window", new EventTarget()); vi.stubGlobal("fetch", request);
});
afterEach(() => { cleanups.forEach(cleanup => cleanup()); cleanups = []; vi.unstubAllGlobals(); });

describe("Plan card after changes in the job workspace", () => {
  it("V2-SQ-F: labels trades.v1 durations as typical times, and leaves other templates' durations plain", async () => {
    const text = (node: React.ReactNode): string => Array.isArray(node) ? node.map(text).join("")
      : React.isValidElement<{ children?: React.ReactNode }>(node) ? text(node.props.children) : node == null || typeof node === "boolean" ? "" : String(node);
    const durations = () => shown().filter(node => node.type === "p" && text(node.props.children as React.ReactNode).startsWith("Joinery · ")).map(node => text(node.props.children as React.ReactNode));
    request.mockResolvedValueOnce(Response.json({ ...view("rev-1", "draft", [task("tiling-prepare", "Prepare the surface")]), templateKey: "trades.v1" }));
    await mount();
    await vi.waitFor(() => expect(durations()).toEqual(["Joinery · 1 hour (Typical time, change to suit) · Day to set"]));
    await quoteSaved("quotes", Response.json({ ...view("rev-2", "draft", [task("fit", "Fit doors")]), templateKey: "splashback-decorating.v1" }));
    await vi.waitFor(() => expect(durations()).toEqual(["Joinery · 1 hour · Day to set"]));
  });

  it("shows the first quote's tasks, a revision's tasks and Switch live without a reload", async () => {
    request.mockResolvedValueOnce(noQuote());
    await mount();
    await vi.waitFor(() => expect(empty()).toBe(true));

    await quoteSaved("quotes", Response.json(view("rev-1", "draft", [task("fit", "Fit doors")])));
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    expect(empty()).toBe(false);

    await quoteSaved("quotes", Response.json(view("rev-2", "draft", [task("hang", "Hang doors")])));
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/hang`]));

    expect(switchLive()).toBe(false);
    await quoteSaved("quotes/acceptance", Response.json(view("rev-2", "accepted", [task("hang", "Hang doors")])));
    await vi.waitFor(() => expect(switchLive()).toBe(true));
  });

  it("re-reads after a lifecycle change and ignores other jobs and reads", async () => {
    request.mockResolvedValueOnce(Response.json(view("rev-1", "accepted", [task("fit", "Fit doors")])));
    await mount();
    request.mockResolvedValue(Response.json({}));
    await jobPageFetch(`/api/jobs/${jobId}/quotes`);
    window.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId: "another-job" } }));
    window.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: "another-job" }));
    expect(planReads()).toBe(1);

    request.mockReset();
    request.mockResolvedValueOnce(Response.json(view("rev-1", "live", [task("fit", "Fit doors")])));
    window.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: jobId }));
    await vi.waitFor(() => expect(switchLive()).toBe(false));
    expect(planReads()).toBe(1);
  });

  it("keeps the newest read when an older one answers last", async () => {
    request.mockResolvedValueOnce(noQuote());
    await mount();
    let answerOld!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { answerOld = resolve; }))
      .mockResolvedValueOnce(Response.json(view("rev-2", "draft", [task("hang", "Hang doors")])));
    window.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } }));
    window.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } }));
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/hang`]));
    answerOld(Response.json(view("rev-1", "draft", [task("fit", "Fit doors")])));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(taskKeys()).toEqual([`${scopeItemId}/hang`]);
  });

  it("V2-C9: a plan that is not made yet shows Make the plan; pressing it makes the plan once and shows its tasks", async () => {
    const makeButton = () => shown().find(node => node.type === "button" && node.props.children === "Make the plan");
    const heard: unknown[] = [];
    const listen = (event: Event) => heard.push((event as CustomEvent).detail);
    window.addEventListener(PLAN_SAVED_EVENT, listen);
    request.mockResolvedValueOnce(Response.json({ planMade: false }));
    await mount();
    await vi.waitFor(() => expect(makeButton()).toBeDefined());
    expect(empty()).toBe(true);
    request.mockResolvedValueOnce(Response.json({ planMade: true, ...view("rev-1", "draft", [task("fit", "Fit doors")]) }));
    (makeButton()!.props.onClick as () => void)();
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    const [url, init] = request.mock.calls.at(-1)!;
    expect(url).toBe(`${planPath}/make`);
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init!.body))).toEqual({ version: "work-plan-make-command.v1" });
    expect(makeButton()).toBeUndefined();
    expect(empty()).toBe(false);
    window.removeEventListener(PLAN_SAVED_EVENT, listen);
    expect(heard).toEqual([{ jobId }]); // the crew briefs re-read once the plan exists
  });

  it("stops listening once the card is gone", async () => {
    request.mockResolvedValueOnce(noQuote());
    await mount();
    cleanups.forEach(cleanup => cleanup()); cleanups = [];
    window.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } }));
    expect(planReads()).toBe(1);
  });
});

describe("Plan task edits", () => {
  const crew = "00000000-0000-4000-8000-000000000020";
  const approved = "00000000-0000-4000-8000-000000000030";
  const form = (assignee: string) => {
    const fields = new FormData();
    for (const [name, value] of Object.entries({ position: "1", trade: "Joinery", duration: "60", day: "", assignee })) fields.set(name, value);
    return fields;
  };

  it("names the approved extra's revision when editing its task", () => {
    const extra = { ...view("rev-1", "accepted", []), tasks: [], variationRevisions: { [scopeItemId]: approved } };
    expect(editCommand(extra, task("fit", "Fit doors"), { trade: "Joinery" }).variationRevisionId).toBe(approved);
    const quoted = { ...view("rev-1", "accepted", []), tasks: [] };
    expect("variationRevisionId" in editCommand(quoted, task("fit", "Fit doors"), { trade: "Joinery" })).toBe(false);
  });

  it("saves against the version the form opened on, not a later re-read", async () => {
    request.mockResolvedValueOnce(Response.json(view("rev-1", "draft", [task("fit", "Fit doors")])));
    await mount();
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    const edit = shown().find(node => node.props["aria-label"] === "Edit task Fit doors")!;
    (edit.props.onClick as () => void)();
    request.mockResolvedValueOnce(Response.json({ ...view("rev-1", "draft", [task("fit", "Fit doors")]), version: 2 }));
    window.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } }));
    await vi.waitFor(() => expect(planReads()).toBe(2));
    await new Promise(resolve => setTimeout(resolve, 10));
    request.mockResolvedValueOnce(Response.json({ code: "WORK_PLAN_VERSION_CONFLICT" }, { status: 409 }));
    const form = shown().find(node => typeof node.props.save === "function")!;
    (form.props.save as (changes: object) => void)({ trade: "Tiling" });
    await vi.waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const [, init] = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(init!.body)).expectedVersion).toBe(1);
  });

  it("V2-WP-FIX: saves against the approved revision the form opened on, so a newer approval is refused as stale", async () => {
    const newer = "00000000-0000-4000-8000-000000000031";
    const extra = (revision: string, title = "Fit doors") =>
      ({ ...view("rev-1", "accepted", [task("fit", title)]), variationRevisions: { [scopeItemId]: revision } });
    request.mockResolvedValueOnce(Response.json(extra(approved)));
    await mount();
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    (shown().find(node => node.props["aria-label"] === "Edit task Fit doors")!.props.onClick as () => void)();
    // A newer approval of the same extra lands while the form is open; the plan's edit version does not move.
    // The refreshed plan carries a distinct title, so the test waits until the refresh is really shown.
    request.mockResolvedValueOnce(Response.json(extra(newer, "Fit doors (revised)")));
    window.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } }));
    await vi.waitFor(() => expect(planReads()).toBe(2));
    await vi.waitFor(() => expect(shown().some(node => node.type === "h3" &&
      ([] as unknown[]).concat(node.props.children).includes("Fit doors (revised)"))).toBe(true));
    request.mockResolvedValueOnce(Response.json({ code: "WORK_PLAN_VERSION_CONFLICT" }, { status: 409 }));
    (shown().find(node => typeof node.props.save === "function")!.props.save as (changes: object) => void)({ trade: "Tiling" });
    await vi.waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const [, init] = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(init!.body)).variationRevisionId).toBe(approved);
  });

  it("tells the crew briefs only after a task edit is saved", async () => {
    const heard: unknown[] = [];
    window.addEventListener(PLAN_SAVED_EVENT, event => heard.push((event as CustomEvent).detail));
    request.mockResolvedValueOnce(Response.json(view("rev-1", "draft", [task("fit", "Fit doors")])));
    await mount();
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    const edit = () => (shown().find(node => node.props["aria-label"] === "Edit task Fit doors")!.props.onClick as () => void)();
    const save = () => (shown().find(node => typeof node.props.save === "function")!.props.save as (changes: object) => void)({ trade: "Tiling" });
    edit();
    request.mockResolvedValueOnce(Response.json({ code: "WORK_PLAN_VERSION_CONFLICT" }, { status: 409 }));
    save();
    await vi.waitFor(() => expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(heard).toEqual([]);
    hooks.values = []; hooks.effects = []; hooks.collecting = true; request.mockReset();
    cleanups.forEach(cleanup => cleanup()); cleanups = [];
    request.mockResolvedValueOnce(Response.json(view("rev-1", "draft", [task("fit", "Fit doors")])));
    await mount();
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    edit();
    request.mockResolvedValueOnce(Response.json({ saved: true }))
      .mockResolvedValueOnce(Response.json({ ...view("rev-1", "draft", [{ ...task("fit", "Fit doors"), trade: "Tiling" }]), version: 2 }));
    save();
    await vi.waitFor(() => expect(heard).toEqual([{ jobId }]));
  });

  it("keeps a linked crew member unless the assignee is changed", () => {
    const linked = { ...task("fit", "Fit doors"), assigneeRef: crew };
    const untouched = editFields(form(""), linked);
    expect("assignee" in untouched).toBe(false);
    expect("assigneeRef" in untouched).toBe(false);
    expect(editFields(form("Sam"), linked).assignee).toBe("Sam");
    expect(editFields(form(""), { ...task("fit", "Fit doors"), assignee: "Sam" }).assignee).toBeNull();
  });

  it("V2-C3C-UI: a crew member picked in the crew picker goes as assigneeRef, never with free text", () => {
    const jordan = "00000000-0000-4000-8000-000000000021";
    const picked = (assigneeRef: string, assignee = "") => { const fields = form(assignee); fields.set("assigneeRef", assigneeRef); return fields; };
    const plain = task("fit", "Fit doors");
    const linked = { ...plain, assigneeRef: crew };
    expect(editFields(picked(jordan), plain)).toMatchObject({ assigneeRef: jordan });
    expect("assignee" in editFields(picked(jordan, "Sam"), plain)).toBe(false);
    expect(editFields(picked(jordan), linked).assigneeRef).toBe(jordan);
    // The same crew member again, untouched: no assignment change.
    const same = editFields(picked(crew), linked);
    expect("assignee" in same || "assigneeRef" in same).toBe(false);
    // "No crew member" clears the crew record; a typed name replaces it instead.
    expect(editFields(picked(""), linked).assigneeRef).toBeNull();
    expect(editFields(picked("", "Sam"), linked)).toMatchObject({ assignee: "Sam" });
    expect("assigneeRef" in editFields(picked("", "Sam"), linked)).toBe(false);
    expect("assigneeRef" in editFields(picked(""), plain)).toBe(false);
  });
});

describe("V2-WP-FIX extras the plan can't place", () => {
  it.each([
    [{ reason: "direction_unknown", planningDropped: false }, "Approved at £0, so the plan cannot tell if it adds or removes work: approve a priced revision to plan it"],
    [{ reason: "direction_unknown", planningDropped: true }, "Approved at £0, so it was taken out of the plan: approve a priced revision to plan it"],
    [{ reason: "omission", planningDropped: true }, "Became an omission, so it was taken out of the plan"],
    [{ reason: "omission", planningDropped: false }, "Approved omission: it removes work, so there is nothing to plan"],
  ] as const)("gives a plain reason for %o", (item, text) => {
    expect(renderToStaticMarkup(<p>{notPlannedReason(item)}</p>)).toBe(`<p>${text}</p>`);
  });

  it("lists each one under Not planned yet, and the card is not empty", async () => {
    request.mockResolvedValueOnce(Response.json({ ...view("rev-1", "accepted", []), extrasNotPlanned: [
      { scopeItemId, title: "Leave the old shed", reason: "direction_unknown", planningDropped: false }] }));
    await mount();
    await vi.waitFor(() => expect(shown().some(node => node.type === "h3" && node.props.children === "Not planned yet")).toBe(true));
    expect(shown().some(node => node.type === "h4" && node.props.children === "Leave the old shed")).toBe(true);
    expect(shown().some(node => node.type === "p" && node.props.children === notPlannedReason({ reason: "direction_unknown", planningDropped: false }))).toBe(true);
    expect(empty()).toBe(false);
  });
});

describe("CW-23 Suggest days", () => {
  const suggestForm = () => shown().find(node => typeof node.props.suggest === "function");
  const status = () => shown().filter(node => node.props.role === "status").map(node => String(node.props.children));

  it("is offered while a task has no day, sends the plan the builder saw, and shows the saved days", async () => {
    const heard: unknown[] = [];
    window.addEventListener(PLAN_SAVED_EVENT, event => heard.push((event as CustomEvent).detail));
    request.mockResolvedValueOnce(Response.json(view("rev-1", "draft", [task("fit", "Fit doors"), task("hang", "Hang doors")])));
    await mount();
    await vi.waitFor(() => expect(suggestForm()).toBeDefined());
    const dated = (date: string) => ({ ...task("fit", "Fit doors"), scheduledDate: date });
    request.mockResolvedValueOnce(Response.json({ suggested: 2, bankHolidaysChecked: true, bankHolidaysCheckedThrough: "2027-12-31", plan: { ...view("rev-1", "draft",
      [dated("2027-01-05"), { ...task("hang", "Hang doors"), scheduledDate: "2027-01-05" }]), version: 3 } }));
    (suggestForm()!.props.suggest as (start: string) => void)("2027-01-05");
    await vi.waitFor(() => expect(suggestForm()).toBeUndefined());
    const [url, init] = request.mock.calls.at(-1)!;
    expect(url).toBe(`${planPath}/suggest-days`);
    expect(JSON.parse(String(init!.body))).toEqual({ version: "work-plan-suggest-days.v1", quoteRevisionId: "rev-1",
      expectedVersion: 1, startDate: "2027-01-05" });
    expect(status()).toContain("2 tasks have a suggested day. Change any day with Edit task. Nothing was sent.");
    expect(heard).toEqual([{ jobId }]);
  });

  it("says the plan changed, and saves nothing, when it moved on since it was shown", async () => {
    request.mockResolvedValueOnce(Response.json(view("rev-1", "draft", [task("fit", "Fit doors")])));
    await mount();
    await vi.waitFor(() => expect(suggestForm()).toBeDefined());
    request.mockResolvedValueOnce(Response.json({ code: "WORK_PLAN_VERSION_CONFLICT" }, { status: 409 }));
    (suggestForm()!.props.suggest as (start: string) => void)("2027-01-05");
    await vi.waitFor(() => expect(shown().some(node => node.props.role === "alert")).toBe(true));
    expect(JSON.stringify(shown().find(node => node.props.role === "alert")!.props.children)).toContain("No days were saved.");
    expect(suggestForm()).toBeUndefined(); // hidden until the plan is reloaded
  });

  it("is not offered once every task has a day", async () => {
    request.mockResolvedValueOnce(Response.json(view("rev-1", "draft", [{ ...task("fit", "Fit doors"), scheduledDate: "2027-01-05" }])));
    await mount();
    await vi.waitFor(() => expect(taskKeys()).toEqual([`${scopeItemId}/fit`]));
    expect(suggestForm()).toBeUndefined();
  });

  it("starts on the next weekday in London, and words the result plainly", () => {
    expect(nextWeekday(new Date("2027-01-08T10:00:00Z"))).toBe("2027-01-11"); // Friday -> Monday
    expect(nextWeekday(new Date("2027-01-04T23:30:00Z"))).toBe("2027-01-05"); // late Monday in London is still Monday
    expect(nextWeekday(new Date("2027-06-07T23:30:00Z"))).toBe("2027-06-09"); // 00:30 BST Tuesday -> Wednesday
    expect(suggestedNotice(1)).toBe("1 task has a suggested day. Change any day with Edit task. Nothing was sent.");
    expect(suggestedNotice(0)).toBe("Every task already has a day. Nothing was changed.");
    expect(suggestedNotice(2, { checked: false, through: "2027-12-31" })).toBe("2 tasks have a suggested day. Change any day with Edit task. "
      + "Nothing was sent. Bank holidays are only known up to 31 Dec, so check any day after that.");
    expect(suggestedNotice(2, { checked: false, through: null })).toContain("Bank holidays could not be checked, so check the days.");
  });
});
