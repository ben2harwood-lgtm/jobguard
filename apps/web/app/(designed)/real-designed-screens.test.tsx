import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobSummary } from "../lib/contracts";
const state = vi.hoisted(() => ({ jobs: [] as JobSummary[], facts: null as Record<string, JobFacts> | null, decisions: null as Decisions | null,
  factReads: [] as Array<{ ids: readonly string[]; paymentDay: boolean; retry?: boolean | undefined }>, riskReads: [] as Array<readonly string[] | null> }));
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: unknown[] = [], effects: (() => void)[] = [];
  const cleanups = new Map<number, () => void>();
  return {
    active: false,
    reset() { for (const cleanup of cleanups.values()) cleanup(); cleanups.clear(); slots.length = 0; effects.length = 0; cursor = 0; },
    render() { cursor = 0; },
    setState(index: number, value: unknown) { slots[index] = value; },
    flush() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value: unknown) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(callback: () => (() => void) | void, deps: unknown[]) {
      const index = cursor++, old = slots[index] as unknown[] | undefined;
      if (!old || !deps.every((value, i) => Object.is(value, old[i]))) {
        slots[index] = deps;
        effects.push(() => { cleanups.get(index)?.(); const cleanup = callback(); if (cleanup) cleanups.set(index, cleanup); });
      }
    },
  };
});
vi.mock("react", async original => {
  const actual = await original<typeof React>();
  return { ...actual,
    useState: (initial: unknown) => hooks.active ? hooks.useState(initial) : actual.useState(initial),
    useRef: (initial: unknown) => hooks.active ? hooks.useRef(initial) : actual.useRef(initial),
    useEffect: (callback: () => (() => void) | void, deps: unknown[]) => hooks.active ? hooks.useEffect(callback, deps) : actual.useEffect(callback, deps),
    // Outside React a context reads its default (main's routes: no V2 close-out provider).
    useContext: (context: React.Context<unknown>) => hooks.active ? (context as unknown as { _currentValue: unknown })._currentValue : actual.useContext(context),
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/" }));
// The hook stand-in above keeps one slot list for the whole tree, so a subtree that appears once data loads shifts
// every later slot. CW-22's practice guide bar renders after the page; none of these tests is about it.
vi.mock("./guide-bar", () => ({ GuideBar: () => null }));
vi.mock("./money-at-risk", async original => {
  const actual = await original<typeof import("./money-at-risk")>();
  return { ...actual, useMoneyAtRisk: (...args: Parameters<typeof actual.useMoneyAtRisk>) => { state.riskReads.push(args[0]?.map(item => item.id) ?? null); return actual.useMoneyAtRisk(...args); } };
});
const closeOut = vi.hoisted(() => ({ v2: false }));
vi.mock("../ui/close-out-route", async original => ({ ...await original<typeof import("../ui/close-out-route")>(), useV2CloseOut: () => closeOut.v2 }));
vi.mock("./designed-ui", async original => {
  const actual = await original<typeof import("./designed-ui")>();
  return { ...actual, Screen: ({ children }: { children: (workspace: Workspace) => React.ReactNode }) => children(workspace),
    useJobs: () => ({ jobs: state.jobs, failed: false }), useJobFacts: (_tenant: string, ids: readonly string[], paymentDay = false, retry?: boolean) => { state.factReads.push({ ids, paymentDay, retry }); return state.facts; },
    useAttention: () => ({ items: actual.attentionJobs(state.jobs, state.decisions, state.facts), complete: state.decisions !== null && state.facts !== null && state.jobs.every(job => actual.jobChecked(state.facts?.[job.id])), loading: state.facts === null && state.decisions === null, failed: state.facts !== null && (state.decisions === null || state.jobs.some(job => !actual.jobChecked(state.facts?.[job.id]))) }) };
});
import { StateScreen, shortDate, quoteLine, agreedLine, attentionJobs, projectBillCheck, readJobFacts, unavailableFacts, jobValueV1, catchLabel, type JobFacts, type Decisions, type Workspace } from "./designed-ui";
import { DesignedNewJob, DesignedJob, JobPaidMoment, JobsList, Overview, MoneyTab, useJobDetail } from "./jobs-screens";
import { Today } from "./home-screens";
import MoneyPage from "./money/page";
vi.stubGlobal("React", React);
const job: JobSummary = { id: "10000000-0000-4000-8000-000000000001", tenantId: "20000000-0000-4000-8000-000000000001", title: "Practice extension", status: "draft", customerLabel: "Customer", siteLabel: "Site", updatedLabel: "", document: { kind: "none", reference: null, delivery: "not_sent" }, customerPayment: "unknown", pilotNoCharge: true, practice: false };
const workspace = { tenantId: job.tenantId, pending: 0, decisions: null, session: { principal: { displayName: "Builder" }, tenants: [{ id: job.tenantId, name: "Firm A" }] } } as Workspace;
it("formats the saved date in London without a revision or weekday, and omits an invalid date", () => {
  expect(shortDate("2026-11-09T12:00:00Z")).toBe("9 Nov");
  expect(shortDate("2026-06-09T23:30:00Z")).toBe("10 Jun");
  expect(shortDate("invalid")).toBe("");
});
it.each([
  ["draft", "none", "not_sent", "Quote not sent yet"],
  ["quoting", "quote", "delivered", "Quote sent, waiting for the customer"],
  ["accepted", "unknown", "unknown", "Quote accepted"],
] as const)("renders the %s quote state on both job card screens and the overview", (status, kind, delivery, text) => {
  const current = { ...job, status, document: { kind, delivery, reference: null } };
  state.jobs = [current];
  for (const screen of [<JobsList workspace={workspace}/>, <Today workspace={workspace}/>, <Overview site="Site" detail={{ job: { ...current, revision: 4, updatedAt: "2026-11-09T12:00:00Z", scopeIdentityIds: [] }, summary: current, value: null, checks: 0, photo: "/design/assets/reference-job-martin.jpg" }}/>]) {
    const html = renderToStaticMarkup(screen);
    expect(html).toContain(text);
    expect(html).not.toContain("Server revision");
    expect(html).not.toContain("£"); // No stored accepted total in these reads; never derive one.
  }
});
it.each(["queued", "outcome_unknown", "unknown"] as const)("does not claim an unconfirmed delivery was sent (%s)", delivery => {
  const text = quoteLine({ ...job, status: "quoting", document: { kind: "unknown", reference: null, delivery } });
  expect(text).not.toBe("Quote sent, waiting for the customer");
  expect(text).not.toBe("Quote not sent yet");
});
it.each(["draft", "accepted", "live"] as const)("adds the agreed line without changing the existing money lines (%s)", status => {
  const html = renderToStaticMarkup(<MoneyTab value={null} status={status}/>);
  expect(html).toContain("Agreed with the customer");
  expect(html).toContain("Agreed total unavailable");
  expect(html).not.toContain("£");
  for (const text of ["Approved extras", "Not automatically invoiced.", "Invoiced", "Including any VAT.", "Recorded as paid", "Entered by hand, not bank-confirmed.", "Still owed", "Invoiced but not yet recorded as paid.", "Priced extras waiting for a customer decision", "Not included in the approved amounts above.", "An extra being approved does not mean it has been invoiced. An invoice being issued does not mean the customer has paid. A manually entered receipt does not prove bank settlement."]) expect(html).toContain(text);
});
it("offers the blank practice firm first and keeps example sign-in as the secondary action", () => {
  const html = renderToStaticMarkup(<StateScreen load={{ state: "signed-out" }} retry={() => {}} title="Today"/>);
  expect(html).toContain('class="btn primary">Start my own practice firm</button>');
  expect(html).toContain('class="btn">Look around an example firm</button>');
  expect(html.indexOf("Start my own practice firm")).toBeLessThan(html.indexOf("Look around an example firm"));
  expect(html).toContain("Made-up jobs only. Nothing is sent or charged.");
});


it.each(["linked", "unlinked", "anonymous"])("opens the designed own-firm button for a %s browser", async kind => {
  hooks.active = true;
  const assign = vi.fn(), retry = vi.fn();
  vi.stubGlobal("window", { location: { assign } });
  const fetcher = vi.fn().mockResolvedValueOnce(kind === "anonymous"
    ? { ok: false, status: 401 }
    : { ok: true, json: async () => ({ version: 1, principal: { displayName: "Builder" }, tenants: [], linkedCompany: kind === "linked" }) });
  if (kind === "linked") fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ csrfToken: "fictional-csrf" }) });
  fetcher.mockResolvedValueOnce({ ok: true });
  vi.stubGlobal("fetch", fetcher);
  const tree = StateScreen({ load: { state: "signed-out" }, retry, title: "Today" });
  function findButton(node: React.ReactNode): React.ReactElement<{ onClick: () => void }> | undefined {
    for (const child of React.Children.toArray(node)) {
      if (!React.isValidElement<{ children?: React.ReactNode; onClick: () => void }>(child)) continue;
      if (child.type === "button" && child.props.children === "Start my own practice firm") return child;
      const found = findButton(child.props.children);
      if (found) return found;
    }
  }
  findButton(tree)!.props.onClick();
  await vi.waitFor(() => expect(kind === "linked" ? assign : retry).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenNthCalledWith(1, "/api/session", { cache: "no-store" });
  if (kind === "linked") {
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(["/api/session", "/api/auth/session", "/api/auth/practice"]);
    expect(fetcher).toHaveBeenLastCalledWith("/api/auth/practice", {
      method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "fictional-csrf" },
      body: JSON.stringify({ version: "linked-practice-company.v1", action: "enter" }),
    });
    expect(assign).toHaveBeenCalledWith("/practice-company");
    expect(retry).not.toHaveBeenCalled();
  } else {
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(["/api/session", "/api/practice-company"]);
    expect(fetcher).toHaveBeenLastCalledWith("/api/practice-company", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "blank-practice-company.v1", action: "start" }),
    });
    expect(assign).not.toHaveBeenCalled();
  }
});

const detailJob = { ...job, revision: 4, updatedAt: "2026-11-09T12:00:00Z", scopeIdentityIds: [] };
it.each([{ scopeIdentityIds: [] }, { scopeIdentityIds: ["30000000-0000-4000-8000-000000000001"] }])("visibly discloses the Overview illustration beside saved job facts (%j)", ({ scopeIdentityIds }) => {
  const html = renderToStaticMarkup(<Overview site="Site" detail={{ job: { ...detailJob, scopeIdentityIds }, summary: job, value: null, checks: 0, photo: "/design/assets/reference-job-martin.jpg" }}/>);
  expect(html).toContain('<p class="photo-disclosure">Illustrative photograph of a property</p>');
  expect(html.indexOf('class="photo-disclosure"')).toBeLessThan(html.indexOf("AGREED WORK"));
  expect(html).toContain(`<h3>${job.title}</h3>`);
  expect(html).toContain(scopeIdentityIds.length ? "1 confirmed item of work." : "The agreed work has not been confirmed yet.");
  expect(html).toContain('src="/design/assets/reference-job-martin.jpg"');
});
const emptyDecisions: Decisions = { decisions: [], counts: { mandatory: 0, advisory: 0, pending: 0 } };
const facts: JobFacts = { agreed: 108000, payment: { state: "not_invoiced", label: "Work under way", paymentStatus: "No invoice issued", invoiceCount: 0 }, value: null, blocker: null, checksAvailable: true };
beforeEach(() => { state.jobs = []; state.facts = null; state.decisions = null; hooks.active = false; });
afterEach(() => { hooks.reset(); hooks.active = false; vi.unstubAllGlobals(); vi.stubGlobal("React", React); });

it("keeps each saved job's illustration when searching, reordering or adding jobs", () => {
  hooks.active = true;
  const second = { ...job, id: "10000000-0000-4000-8000-000000000002", title: "Second fictional job" };
  const added = { ...job, id: "10000000-0000-4000-8000-000000000003", title: "Added fictional job" };
  const photos = () => {
    hooks.render();
    const html = renderToStaticMarkup(<JobsList workspace={workspace}/>);
    return Object.fromEntries([...html.matchAll(/<article class="job-row"><img[^>]*src="([^"]+)"[^>]*alt="Illustrative building"[^>]*\/><div class="job-name"><strong>([^<]+)<\/strong>/gu)].map(([, src, title]) => [title, src]));
  };
  state.jobs = [job, second];
  const original = photos();
  expect(Object.keys(original)).toEqual([job.title, second.title]);
  expect(new Set(Object.values(original)).size).toBe(2);
  state.jobs = [second, job];
  expect(photos()).toEqual(original);
  state.jobs = [added, second, job];
  expect(photos()).toMatchObject(original);
  hooks.setState(0, job.title);
  expect(photos()).toEqual({ [job.title]: original[job.title] });
  hooks.setState(0, "no matching job");
  expect(photos()).toEqual({});
  hooks.setState(0, "");
  expect(photos()).toMatchObject(original);
});

it("loads the same illustration in Overview regardless of the saved list order or a missing summary", async () => {
  const second = { ...job, id: "10000000-0000-4000-8000-000000000002", title: "Second fictional job" };
  state.jobs = [second, job];
  const list = renderToStaticMarkup(<JobsList workspace={workspace}/>);
  const photo = /src="([^"]+)"[^>]*alt="Illustrative building"[^>]*\/><div class="job-name"><strong>Practice extension<\/strong>/u.exec(list)?.[1];
  expect(photo).toBeTruthy();
  for (const jobs of [[second, job], [job, second], []]) {
    hooks.reset(); hooks.active = true;
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", vi.fn(async (url: string) => response(url.startsWith("/api/jobs?")
      ? { version: 1, tenantId: job.tenantId, jobs }
      : { version: 1, environment: "synthetic_demo", job: detailJob })));
    const render = () => { hooks.render(); const html = renderToStaticMarkup(<DesignedJob jobId={job.id} tab="overview"/>); hooks.flush(); return html; };
    render();
    await vi.waitFor(() => expect(render()).toContain(`src="${photo}" alt="Illustrative photograph of a property"`));
  }
});

it("shows the active accepted gross on every designed card and Money without inventing invoice money", () => {
  state.jobs = [{ ...job, status: "live" }]; state.facts = { [job.id]: facts }; state.decisions = emptyDecisions;
  for (const screen of [<JobsList workspace={workspace}/>, <Today workspace={workspace}/>, <Overview site="Site" detail={{ job: detailJob, summary: job, value: null, checks: 0, photo: "", facts, attentionComplete: true }}/>, <MoneyTab value={null} status="live" facts={facts}/>]) {
    const html = renderToStaticMarkup(screen);
    expect(html).toContain("Agreed £1,080.00");
    expect(html).not.toContain("total not available here");
    expect(html).toContain("No invoice issued");
    expect(html.toLowerCase()).toContain("not bank-confirmed");
  }
});
it("shows both locked bills once per job, with every reason, and never shows an all-clear during partial failure", () => {
  const second = { ...job, id: "10000000-0000-4000-8000-000000000002", title: "Second fictional job" };
  const blocker = "Final Check failed — this bill stays locked. Open Work to review the Final Check.";
  state.jobs = [job, second]; state.facts = { [job.id]: { ...facts, blocker }, [second.id]: { ...facts, blocker } };
  state.decisions = { ...emptyDecisions, decisions: [{ id: "decision", jobId: job.id, jobLabel: job.title, title: "Review extra", detail: "A builder decision", classification: "mandatory", resolution: "open" }] };
  const html = renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(html).toMatch(/<strong>2<\/strong><small[^>]*>jobs need attention/u);
  expect(html).toContain("View all (2 jobs)");
  expect(html.match(/Final Check failed/g)).toHaveLength(2);
  expect(html).toContain("Review extra: A builder decision");
  for (const current of state.jobs) expect(html).toContain(current.title);
  state.facts[second.id] = unavailableFacts;
  const partial = renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(partial).toContain("Final Check failed");
  expect(partial).toContain("Some job checks could not be loaded");
  expect(partial).not.toContain("No immediate action");
});
it("only reports no immediate action when every required check succeeded", () => {
  state.jobs = [job]; state.facts = { [job.id]: facts }; state.decisions = emptyDecisions;
  expect(renderToStaticMarkup(<Today workspace={workspace}/>)).toContain("No immediate action");
  state.decisions = null;
  expect(renderToStaticMarkup(<Today workspace={workspace}/>)).not.toContain("No immediate action");
});
it.each([null, undefined, 0, 480000])("keeps absent, unavailable and saved acceptance distinct (%s)", agreed => {
  expect(agreedLine({ ...facts, agreed })).toBe(agreed === null ? "Nothing currently agreed" : agreed === undefined ? "Agreed total unavailable" : `Agreed £${agreed === 0 ? "0.00" : "4,800.00"}`);
});
const lock = (status: "pending" | "failed" | "completed" | null, guard: "FINAL_CHECK_NOT_COMPLETE" | "FINAL_CHECK_FAILED" | null) => ({
  version: "final-account-lock.view.v1", jobId: job.id, lock: { id: job.id, tenantId: job.tenantId, jobId: job.id }, checkStatus: status, invoiceGuard: guard,
});
it.each([
  ["pending", "FINAL_CHECK_NOT_COMPLETE", "Waiting for the Final Check"],
  ["failed", "FINAL_CHECK_FAILED", "Final Check failed"],
  ["completed", null, null],
  [null, "FINAL_CHECK_NOT_COMPLETE", "Waiting for the Final Check"],
] as const)("projects %s checks from builder-visible lock metadata", (status, guard, expected) => {
  const result = projectBillCheck(lock(status, guard), job.id, job.tenantId);
  if (expected === null) expect(result).toBeNull(); else expect(result).toContain(expected);
});
it("rejects a substituted lock job or workspace and never uses signal or reveal counts", () => {
  expect(() => projectBillCheck(lock("failed", "FINAL_CHECK_FAILED"), "other-job", job.tenantId)).toThrow();
  expect(() => projectBillCheck(lock("failed", "FINAL_CHECK_FAILED"), job.id, "other-firm")).toThrow();
  expect(projectBillCheck({ ...lock("completed", null), hiddenSignals: 99, revealItems: [1, 2] }, job.id, job.tenantId)).toBeNull();
  expect(attentionJobs([job], emptyDecisions, { [job.id]: facts })).toEqual([]);
});
function response(body: unknown, status = 200) { return { ok: status === 200, status, json: async () => body } as Response; }
it.each(["focus", "job-saved", "job-lifecycle-changed", "jobguard:invoice-changed"])("keeps Work mounted during a %s refresh and clears it on denied access", async event => {
 const events = new EventTarget(); vi.stubGlobal("window", events);
 const fetch = vi.fn(async (url: string) => response(url.includes("?tenantId=")
  ? { version: 1, tenantId: job.tenantId, jobs: [job] }
  : { version: 1, environment: "synthetic_demo", job: detailJob }));
 vi.stubGlobal("fetch", fetch); hooks.active = true;
 const render = (id = job.id, tenantId = job.tenantId) => {
  hooks.render(); const result = useJobDetail(id, tenantId); hooks.flush(); return result;
 };
 expect(render().detail).toBeNull();
 await vi.waitFor(() => expect(render().detail?.job.id).toBe(job.id));
 const saved = render().detail;
 let release!: (value: Response) => void;
 fetch.mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
 events.dispatchEvent(event === "focus" ? new Event(event) : new CustomEvent(event, { detail: { jobId: job.id } }));
 expect(render().detail).toBe(saved);
 // A second render observes state updates queued by the refresh effect.
 expect(render().detail).toBe(saved);
 release(response({}, 403));
 await vi.waitFor(() => expect(render()).toMatchObject({ detail: null, failed: "forbidden" }));
});
it.each([["a 503", () => response({}, 503)], ["a dropped connection", () => { throw new TypeError("fetch failed"); }],
  ["a failed job list", null]] as const)("keeps the same job's Work mounted through %s on refresh, then takes the next good read", async (_, fail) => {
 const events = new EventTarget(); vi.stubGlobal("window", events);
 const good = async (url: string) => response(url.includes("?tenantId=")
  ? { version: 1, tenantId: job.tenantId, jobs: [job] }
  : { version: 1, environment: "synthetic_demo", job: detailJob });
 const fetch = vi.fn(good);
 vi.stubGlobal("fetch", fetch); hooks.active = true;
 const render = () => { hooks.render(); const result = useJobDetail(job.id, job.tenantId); hooks.flush(); return result; };
 render(); await vi.waitFor(() => expect(render().detail?.job.id).toBe(job.id));
 const saved = render().detail;
 const calls = fetch.mock.calls.length;
 fetch.mockImplementation(async (url: string) => fail ? fail() : url.includes("?tenantId=") ? response({}, 503) : good(url));
 events.dispatchEvent(new Event("focus"));
 await vi.waitFor(() => { render(); expect(fetch.mock.calls.length).toBeGreaterThan(calls); });
 await new Promise(resolve => setTimeout(resolve, 10));
 expect(render()).toMatchObject({ detail: saved, failed: null });
 fetch.mockImplementation(good);
 events.dispatchEvent(new Event("focus"));
 await vi.waitFor(() => expect(render().detail).not.toBe(saved));
 expect(render()).toMatchObject({ detail: { job: { id: job.id } }, failed: null });
});
it("still clears Work when the job list refuses on refresh", async () => {
 const events = new EventTarget(); vi.stubGlobal("window", events);
 const fetch = vi.fn(async (url: string) => response(url.includes("?tenantId=")
  ? { version: 1, tenantId: job.tenantId, jobs: [job] }
  : { version: 1, environment: "synthetic_demo", job: detailJob }));
 vi.stubGlobal("fetch", fetch); hooks.active = true;
 const render = () => { hooks.render(); const result = useJobDetail(job.id, job.tenantId); hooks.flush(); return result; };
 render(); await vi.waitFor(() => expect(render().detail?.job.id).toBe(job.id));
 fetch.mockImplementation(async (url: string) => url.includes("?tenantId=") ? response({}, 401)
  : response({ version: 1, environment: "synthetic_demo", job: detailJob }));
 events.dispatchEvent(new Event("focus"));
 await vi.waitFor(() => expect(render()).toMatchObject({ detail: null, failed: "forbidden" }));
});
it("still shows the load failure when the first read fails", async () => {
 vi.stubGlobal("window", new EventTarget());
 vi.stubGlobal("fetch", vi.fn(async () => response({}, 503))); hooks.active = true;
 const render = () => { hooks.render(); const result = useJobDetail(job.id, job.tenantId); hooks.flush(); return result; };
 render(); await vi.waitFor(() => expect(render()).toMatchObject({ detail: null, failed: "unavailable" }));
});
it("hides the previous job immediately when the job or tenant changes", async () => {
 vi.stubGlobal("window", new EventTarget());
 vi.stubGlobal("fetch", vi.fn(async (url: string) => response(url.includes("?tenantId=")
  ? { version: 1, tenantId: job.tenantId, jobs: [job] }
  : { version: 1, environment: "synthetic_demo", job: detailJob })));
 hooks.active = true;
 const render = (id = job.id, tenant = job.tenantId) => {
  hooks.render(); const result = useJobDetail(id, tenant); hooks.flush(); return result;
 };
 render(); await vi.waitFor(() => expect(render().detail?.job.id).toBe(job.id));
 expect(render("10000000-0000-4000-8000-000000000002").detail).toBeNull();
 expect(render(job.id, "20000000-0000-4000-8000-000000000002").detail).toBeNull();
});
const invoice = { id: job.id, number: "P-1", issuedOn: "2026-11-10", recipient: "fictional@example.invalid", pdfSha256: "a".repeat(64), finalAccountRevisionId: job.id, sourceHash: "a".repeat(64), netPence: 90000, taxPence: 18000, totalPence: 108000, balancePence: 0, customerCreditPence: 0, paidPence: 108000, creditedPence: 0, delivery: "simulated_delivery" };
function reads(overrides: Record<string, Response> = {}) {
  return vi.fn(async (url: string) => {
    const route = url.replace(`/api/jobs/${job.id}`, "");
    if (overrides[route]) return overrides[route]!;
    const bodies: Record<string, unknown> = {
      "": { version: 1, environment: "synthetic_demo", job: detailJob },
      "/quotes/acceptance": { version: 1, environment: "synthetic_demo", jobId: job.id, activeAcceptance: { totalPence: 108000 }, currentDocument: { totalPence: 999999 } },
      "/customer-invoices": { version: 1, environment: "synthetic_demo", jobId: job.id, invoices: [invoice] },
      "/value": { version: "job-value.v1", environment: "synthetic_demo", jobId: job.id, approvedExtras: { pence: null }, invoicedGross: { pence: 108000 }, recordedGross: { pence: 108000 }, outstandingGross: { pence: 0 }, pendingExtras: [] },
      "/final-account/lock": lock("completed", null),
    };
    return response(bodies[route]);
  });
}
it.each([
  ["paid", { paidPence: 108000, creditedPence: 0, balancePence: 0 }],
  ["part_paid", { paidPence: 50000, creditedPence: 0, balancePence: 58000 }],
  ["unpaid", { paidPence: 0, creditedPence: 0, balancePence: 108000 }], // reversed receipt
  ["credited", { paidPence: 0, creditedPence: 108000, balancePence: 0 }],
] as const)("uses saved receipts and credits for %s without changing agreed money", async (expected, amounts) => {
  vi.stubGlobal("fetch", reads({ "/customer-invoices": response({ version: 1, environment: "synthetic_demo", jobId: job.id, invoices: [{ ...invoice, ...amounts }] }) }));
  const result = await readJobFacts(job.id, job.tenantId);
  expect(result.payment?.state).toBe(expected); expect(result.agreed).toBe(108000);
});
it("on JobGuard Ultimate reads the bill check from V2's close-out read, never main's lock read (which refuses V2)", async () => {
  const fetch = reads({ "/final-account/lock": response({ code: "FORBIDDEN" }, 403), "/close-out/account": response(lock("failed", null)) });
  vi.stubGlobal("fetch", fetch);
  const result = await readJobFacts(job.id, job.tenantId, undefined, true);
  expect(result.checksAvailable).toBe(true);
  expect(result.blocker).toMatch(/^Final Check failed/u);
  const paths = fetch.mock.calls.map(([url]) => String(url));
  expect(paths).toContain(`/api/jobs/${job.id}/close-out/account`);
  expect(paths.some(path => path.includes("/final-account"))).toBe(false);
});
function paidReads({ pilot = false, extras = 101, paidOn = "2026-12-20", source = job.id, invoices = [invoice], receiptId = invoice.id,
  stageInvoices = undefined as unknown[] | undefined } = {}) {
  const check = lock("completed", null);
  const receipt = { id: job.id, paidOn, amountPence: 108000, method: "cash", reference: "Practice", recordedAt: "2026-12-20", reversal: null };
  return reads({
    "/close-out/account": response({ ...check, lock: { ...check.lock, finalAccountRevisionId: job.id },
      account: { id: job.id, lines: [{ kind: "variation", commercialRevisionId: job.id }] } }),
    "/customer-invoices": response({ version: 1, environment: "synthetic_demo", jobId: job.id, invoices, ...(pilot && { pilot }), ...(stageInvoices && { stageInvoices }) }),
    "/value": response({ version: "job-value.v1", environment: "synthetic_demo", jobId: job.id,
      approvedExtras: { pence: extras, sources: [{ id: source }] }, invoicedGross: { pence: 108000 },
      recordedGross: { pence: 108000 }, outstandingGross: { pence: 0 }, pendingExtras: [] }),
    [`/customer-invoices/${invoice.id}/receipts`]: response({ version: 1, jobId: job.id, environment: "synthetic_demo",
      invoice: { ...invoice, id: receiptId }, eligibleRecoveryPrincipalPence: 0, baseCreditPence: 0,
      receipts: [receipt, { ...receipt, id: job.tenantId, paidOn: "2099-01-01",
        reversal: { id: job.id, reason: "Wrong date", reversedAt: "2099-01-01" } }] }),
  });
}
it("CW-34 counts the job once on the last unreversed payment day and leaves out last year's jobs", async () => {
  const year = new Date().getUTCFullYear();
  vi.stubGlobal("fetch", paidReads({ paidOn: `${year}-01-01` }));
  const paid = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  expect(paid.paidExtras).toEqual({ invoiceIds: [invoice.id], paidOn: `${year}-01-01` });
  const second = { ...job, id: "10000000-0000-4000-8000-000000000002" };
  state.jobs = [job, second].map(item => ({ ...item, customerPayment: "settled" }));
  state.facts = { [job.id]: paid, [second.id]: { ...paid, paidExtras: { invoiceIds: [second.id], paidOn: `${year - 1}-12-31` } } };
  const today = () => renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(today()).toContain("Extras kept this year: £1.01");
  state.facts[second.id] = { ...paid, paidExtras: { invoiceIds: [second.id], paidOn: `${year}-01-02` } };
  expect(today()).toContain("Extras kept this year: £2.02");
  vi.stubGlobal("fetch", paidReads({ receiptId: second.id }));
  state.facts[second.id] = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  expect(today()).not.toContain("Extras kept this year");
});
it("CW-34 takes the payment day from stage invoice receipts too, so a stage paid this year counts this year", async () => {
  // Neon at c4716885: V2 stage invoices can be paid after (or instead of) the final invoice's receipts.
  const year = new Date().getUTCFullYear();
  const stage = { id: "10000000-0000-4000-8000-000000000021", number: "S-1", totalPence: 5000, paidPence: 5000, creditedPence: 0,
    balancePence: 0, customerCreditPence: 0, lastPaidOn: `${year}-01-05` };
  vi.stubGlobal("fetch", paidReads({ paidOn: `${year - 1}-12-31`, stageInvoices: [stage] }));
  expect((await readJobFacts(job.id, job.tenantId, undefined, true, true)).paidExtras)
    .toEqual({ invoiceIds: [invoice.id], paidOn: `${year}-01-05` });
  vi.stubGlobal("fetch", paidReads({ pilot: true, paidOn: `${year - 1}-12-31`, stageInvoices: [stage] }));
  expect((await readJobFacts(job.id, job.tenantId, undefined, true, true)).paidExtras)
    .toEqual({ pilot: true, invoiceIds: [invoice.id, stage.id], paidOn: `${year}-01-05` });
  // A paid stage whose receipt day is unknown leaves the day unknown, so Today never files the job under the wrong year.
  const { lastPaidOn: _day, ...undated } = stage;
  vi.stubGlobal("fetch", paidReads({ paidOn: `${year - 1}-12-31`, stageInvoices: [undated] }));
  expect((await readJobFacts(job.id, job.tenantId, undefined, true, true)).paidExtras).toEqual({ invoiceIds: [invoice.id] });
});
it("CW-34 leaves a job out of the yearly extras once any stage invoice is credited or holds customer credit", async () => {
  // Codex BD7 P1: only the final invoices' credits were checked, so a credited stage could still put the job's extras
  // (and its stage payment day) into this year's figure and overstate it. Credit notes on stage invoices (#1831) set
  // creditedPence on the stage; an overpaid stage holds customerCreditPence. Either way the job is left out.
  const year = new Date().getUTCFullYear();
  const stage = { id: "10000000-0000-4000-8000-000000000021", number: "S-1", totalPence: 5000, paidPence: 5000, creditedPence: 0,
    balancePence: 0, customerCreditPence: 0, lastPaidOn: `${year}-01-05` };
  vi.stubGlobal("fetch", paidReads({ paidOn: `${year}-01-01`, stageInvoices: [stage] }));
  expect((await readJobFacts(job.id, job.tenantId, undefined, true, true)).paidExtras)
    .toEqual({ invoiceIds: [invoice.id], paidOn: `${year}-01-05` });
  // A second stage, so the job stays "paid" on the stage that is fine and only the credited one can leave it out.
  const second = { ...stage, id: "10000000-0000-4000-8000-000000000022", number: "S-2" };
  // Overpaid stage: the read succeeds and the job is paid, so only the credit check leaves it out (Neon at 5bf7a088).
  vi.stubGlobal("fetch", paidReads({ paidOn: `${year}-01-01`, stageInvoices: [stage, { ...second, totalPence: 0, customerCreditPence: 5000 }] }));
  const overpaid = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  expect(overpaid).toMatchObject({ checksAvailable: true, payment: { state: "paid" } });
  expect(overpaid.paidExtras).toBeUndefined();
  // Credited stages: today's contract still refuses a stage with creditedPence (the read fails closed); once #1831's
  // stage credit notes widen it, the read succeeds and the credit check must still leave the job out.
  for (const credited of [{ ...second, creditedPence: 1000, paidPence: 4000 },
    { ...second, creditedPence: 5000, paidPence: 5000, customerCreditPence: 5000 }]) {
    vi.stubGlobal("fetch", paidReads({ paidOn: `${year}-01-01`, stageInvoices: [stage, credited] }));
    const facts = await readJobFacts(job.id, job.tenantId, undefined, true, true);
    expect(facts.paidExtras).toBeUndefined();
    if (facts.checksAvailable) expect(facts.payment?.state).toBe("paid");
  }
  // On Today the overpaid job is simply left out: another paid job's extras still show.
  const other = { ...job, id: "10000000-0000-4000-8000-000000000002" };
  state.jobs = [job, other].map(item => ({ ...item, customerPayment: "settled" }));
  state.facts = { [job.id]: overpaid, [other.id]: { ...overpaid, paidExtras: { invoiceIds: [other.id], paidOn: `${year}-01-02` } } };
  const today = renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(today).toContain("Extras kept this year: £1.01");
});
it("CW-34 hides the yearly figure when a job whose payment state is unknown failed to load", async () => {
  const year = new Date().getUTCFullYear();
  vi.stubGlobal("fetch", paidReads({ paidOn: `${year}-01-01` }));
  const paid = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  const second = { ...job, id: "10000000-0000-4000-8000-000000000003" };
  state.jobs = [{ ...job, customerPayment: "settled" }, { ...second, customerPayment: "unknown" }];
  state.facts = { [job.id]: paid, [second.id]: { ...paid, paidExtras: { invoiceIds: [second.id], paidOn: `${year}-01-02` } } };
  const today = () => renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(today()).toContain("Extras kept this year: £2.02");
  const { paidExtras: _unread, ...failed } = paid;
  state.facts[second.id] = { ...failed, checksAvailable: false };
  expect(today()).not.toContain("Extras kept this year");
});
it("CW-34 Today reads payment days only for paid jobs (or jobs whose payment state is unknown), and those first", () => {
  const ids = ["10000000-0000-4000-8000-000000000011", "10000000-0000-4000-8000-000000000012", "10000000-0000-4000-8000-000000000013"];
  state.jobs = (["settled", "due", "unknown"] as const).map((customerPayment, index) => ({ ...job, id: ids[index]!, customerPayment }));
  state.facts = {}; state.factReads = []; state.riskReads = [];
  renderToStaticMarkup(<Today workspace={workspace}/>);
  // The paid jobs are read first; every job's checks are asked for once those are in.
  expect(state.factReads.map(read => [read.paymentDay, read.ids])).toEqual([[true, [ids[0], ids[2]]], [false, ids]]);
  expect(state.riskReads).toEqual([ids]);
  state.factReads = []; state.riskReads = []; state.facts = null;
  renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(state.factReads.map(read => [read.paymentDay, read.ids])).toEqual([[true, [ids[0], ids[2]]], [false, []]]);
  expect(state.riskReads).toEqual([null]); // money at risk waits its turn too
});
it.each([
  { extras: 0 }, { source: job.tenantId },
  { invoices: [{ ...invoice, creditedPence: 108000, paidPence: 0 }] },
  { invoices: [{ ...invoice, paidPence: 107999, balancePence: 1 }] },
  { invoices: [{ ...invoice, paidPence: 0, balancePence: 108000 }] },
  { invoices: [invoice, { ...invoice, id: job.tenantId, paidPence: 0, balancePence: 108000 }] },
])("CW-34 hides unbilled, absent, credited or still owed extras %#", async input => {
  const fetch = paidReads(input);
  vi.stubGlobal("fetch", fetch);
  const result = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  expect(result.paidExtras).toBeUndefined();
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/receipts"))).toBe(false);
});
// CW-12: a finished Final Check's unanswered items show on Today, by count only, and a failed read changes nothing else.
const found = (disposition: string | null, n: number) => ({ signalId: `30000000-0000-4000-8000-00000000000${n}`, signalRevision: 0, description: `Found ${n}`, evidence: [],
  comparisons: { lockedLineIds: [], baselineItemIds: [] }, estimatedValuePence: null, disposition, answer: disposition });
it("counts a finished Final Check's unanswered items for Today and links them to the check", async () => {
  const fetch = reads({ "/final-check": response({ state: "completed", lockId: job.id, runId: job.id, items: [found(null, 1), found("not_chargeable", 2), found(null, 3)] }) });
  vi.stubGlobal("fetch", fetch);
  const result = await readJobFacts(job.id, job.tenantId);
  expect(result.found).toBe(2); expect(result.checksAvailable).toBe(true); expect(result.blocker).toBeNull();
  const [item] = attentionJobs([job], emptyDecisions, { [job.id]: result });
  expect(item!.links).toContainEqual({ label: "Final Check found 2 things that may be missing from your bill. Answer them before you send the bill.", href: `/jobs/${job.id}/work#final-check` });
  expect(item!.reasons.join(" ")).not.toMatch(/Found [0-9]|£/u);
  const answered = reads({ "/final-check": response({ state: "completed", lockId: job.id, runId: job.id, items: [found("already_included", 1)] }) });
  vi.stubGlobal("fetch", answered);
  expect(attentionJobs([job], emptyDecisions, { [job.id]: await readJobFacts(job.id, job.tenantId) })).toEqual([]);
});
it.each([["pending", "FINAL_CHECK_NOT_COMPLETE"], ["failed", "FINAL_CHECK_FAILED"]] as const)("never reads the check's items while it is %s", async (status, guard) => {
  const fetch = reads({ "/final-account/lock": response(lock(status, guard)) });
  vi.stubGlobal("fetch", fetch);
  const result = await readJobFacts(job.id, job.tenantId);
  expect(result.found).toBeNull();
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/final-check"))).toBe(false);
});
it("never shows an all-clear when the finished check can't be read, and keeps the other facts", async () => {
  vi.stubGlobal("fetch", reads({ "/final-check": response({ code: "UNAVAILABLE" }, 500) }));
  const result = await readJobFacts(job.id, job.tenantId);
  expect(result.found).toBeNull(); expect(result.foundAvailable).toBe(false);
  expect(result.checksAvailable).toBe(true); expect(result.blocker).toBeNull(); expect(result.agreed).toBe(108000);
  state.jobs = [job]; state.facts = { [job.id]: result }; state.decisions = emptyDecisions;
  const html = renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(html).not.toContain("No immediate action");
  expect(html).toContain("Some job checks could not be loaded");
  state.facts = { [job.id]: { ...result, found: 0, foundAvailable: true } };
  expect(renderToStaticMarkup(<Today workspace={workspace}/>)).toContain("No immediate action");
});
it("marks a locked bill whose check is still running, and only that, as checking", async () => {
  vi.stubGlobal("fetch", reads({ "/final-account/lock": response(lock("pending", "FINAL_CHECK_NOT_COMPLETE")) }));
  expect((await readJobFacts(job.id, job.tenantId)).checking).toBe(true);
  vi.stubGlobal("fetch", reads({ "/final-account/lock": response(lock("failed", "FINAL_CHECK_FAILED")) }));
  expect((await readJobFacts(job.id, job.tenantId)).checking).toBe(false);
  vi.stubGlobal("fetch", reads());
  expect((await readJobFacts(job.id, job.tenantId)).checking).toBe(false);
});
it("reads a running check again quietly every 15 s, through a failed read, until it finishes, then stops", async () => {
  const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.stubGlobal("window", new EventTarget());
    let status: "pending" | "completed" = "pending", failNext = false;
    const fetch = vi.fn((url: string) => reads({
      "/final-account/lock": url.endsWith("/final-account/lock") && failNext ? (failNext = false, response({ code: "UNAVAILABLE" }, 503))
        : response(status === "pending" ? lock("pending", "FINAL_CHECK_NOT_COMPLETE") : lock("completed", null)),
      "/final-check": response({ state: "completed", lockId: job.id, runId: job.id, items: [found(null, 1)] }),
    })(url));
    vi.stubGlobal("fetch", fetch); hooks.active = true;
    const render = () => { hooks.render(); const result = actual.useJobFacts(job.tenantId, [job.id]); hooks.flush(); return result; };
    render();
    await vi.waitFor(() => expect(render()?.[job.id]?.checking).toBe(true));
    const lockReads = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/final-account/lock")).length;
    expect(lockReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS);
    await vi.waitFor(() => expect(lockReads()).toBe(2));
    expect(render()?.[job.id]?.checking).toBe(true); // a quiet read keeps the facts on screen
    // One failed read (503) while polling doesn't stop the polling.
    failNext = true;
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS);
    await vi.waitFor(() => expect(lockReads()).toBe(3));
    await vi.waitFor(() => expect(render()?.[job.id]?.checksAvailable).toBe(false));
    status = "completed";
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS);
    await vi.waitFor(() => expect(render()?.[job.id]?.found).toBe(1));
    expect(render()?.[job.id]?.checking).toBe(false);
    const after = lockReads();
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS * 3);
    expect(lockReads()).toBe(after);
    hooks.reset();
  } finally { vi.useRealTimers(); }
});
it.each(["/value", "/receipts"])("CW-34 reads a paid job again quietly after one failed %s read, and leaves the jobs that loaded alone", async failing => {
  const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.stubGlobal("window", new EventTarget());
    const second = "10000000-0000-4000-8000-000000000009", paidOn = `${new Date().getUTCFullYear()}-01-01`;
    let failures = 1;
    const paid = paidReads({ paidOn });
    // The second job answers exactly as the first does, under its own id.
    const fetch = vi.fn(async (url: string) => {
      if (url.startsWith(`/api/jobs/${job.id}`) && url.endsWith(failing) && failures-- > 0) return response({ code: "UNAVAILABLE" }, 503);
      if (!url.startsWith(`/api/jobs/${second}`)) return paid(url);
      const answer = await paid(url.replaceAll(second, job.id));
      return response(JSON.parse(JSON.stringify(await answer.json()).replaceAll(job.id, second)));
    });
    vi.stubGlobal("fetch", fetch); hooks.active = true; closeOut.v2 = true;
    const render = () => { hooks.render(); const result = actual.useJobFacts(job.tenantId, [job.id, second], true); hooks.flush(); return result; };
    const reads = (id: string) => fetch.mock.calls.filter(([url]) => url === `/api/jobs/${id}`).length;
    render();
    await vi.waitFor(() => expect(render()?.[second]?.paidExtras?.paidOn).toBe(paidOn));
    expect(render()?.[job.id]?.paidExtras?.paidOn).toBeUndefined();
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS);
    await vi.waitFor(() => expect(render()?.[job.id]?.paidExtras?.paidOn).toBe(paidOn));
    expect(render()?.[second]?.paidExtras?.paidOn).toBe(paidOn);
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS * 3);
    expect([reads(job.id), reads(second)]).toEqual([2, 1]);
    hooks.reset();
  } finally { closeOut.v2 = false; vi.useRealTimers(); }
});
it("CW-34 one paid job's answer that never comes holds nothing back past a round, and is asked for again", async () => {
  const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.stubGlobal("window", new EventTarget());
    const second = "10000000-0000-4000-8000-000000000009", paidOn = `${new Date().getUTCFullYear()}-01-01`;
    let hangs = 1;
    const paid = paidReads({ paidOn });
    const fetch = vi.fn(async (url: string) => {
      if (url === `/api/jobs/${job.id}/value` && hangs-- > 0) return new Promise<Response>(() => {});
      if (!url.startsWith(`/api/jobs/${second}`)) return paid(url);
      const answer = await paid(url.replaceAll(second, job.id));
      return response(JSON.parse(JSON.stringify(await answer.json()).replaceAll(job.id, second)));
    });
    vi.stubGlobal("fetch", fetch); hooks.active = true; closeOut.v2 = true;
    const render = () => { hooks.render(); const result = actual.useJobFacts(job.tenantId, [job.id, second], true); hooks.flush(); return result; };
    render();
    await vi.advanceTimersByTimeAsync(actual.READ_ROUND_MS - 1);
    expect(render()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(render()?.[second]?.paidExtras?.paidOn).toBe(paidOn));
    expect(render()?.[job.id]?.checksAvailable).toBe(false);
    await vi.advanceTimersByTimeAsync(actual.CHECKING_MS);
    await vi.waitFor(() => expect(render()?.[job.id]?.paidExtras?.paidOn).toBe(paidOn));
    hooks.reset();
  } finally { closeOut.v2 = false; vi.useRealTimers(); }
});
it.each([
  ["no bill lines", "/close-out/account", (body: any) => { delete body.account.lines; }],
  ["no account on a locked bill", "/close-out/account", (body: any) => { body.account = null; }],
  ["an extra's bill line without its approval", "/close-out/account", (body: any) => { delete body.account.lines[0].commercialRevisionId; }],
  ["no approval sources", "/value", (body: any) => { delete body.approvedExtras.sources; }],
  ["no recorded total", "/value", (body: any) => { body.recordedGross.pence = null; }],
  ["no paid amount on the invoice", "/customer-invoices", (body: any) => { delete body.invoices[0].paidPence; }],
])("CW-34 an answer with %s hides the yearly figure instead of showing it short", async (_what, suffix, drop) => {
  const year = new Date().getUTCFullYear(), paid = paidReads({ paidOn: `${year}-01-01` });
  vi.stubGlobal("fetch", paid);
  const whole = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  vi.stubGlobal("fetch", async (url: string) => {
    const body = structuredClone(await (await paid(url)).json());
    if (url.endsWith(suffix)) drop(body);
    return response(body);
  });
  const part = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  expect([part.paidExtras, part.paidExtrasUnknown]).toEqual([undefined, true]);
  const second = { ...job, id: "10000000-0000-4000-8000-000000000002" };
  state.jobs = [job, second].map(item => ({ ...item, customerPayment: "settled" }));
  state.facts = { [job.id]: whole, [second.id]: part };
  expect(renderToStaticMarkup(<Today workspace={workspace}/>)).not.toContain("Extras kept this year");
});
it.each([
  ["a credit", "/customer-invoices", (body: any) => { body.invoices[0].creditedPence = 500; }],
  ["money still owed", "/value", (body: any) => { body.outstandingGross.pence = 500; }],
  ["an extra that isn't on the bill", "/close-out/account", (body: any) => { body.account.lines = []; }],
  ["no extras on the bill and no list of approvals", "", (body: any) => { if (body.account) body.account.lines = []; if (body.approvedExtras) delete body.approvedExtras.sources; }],
  ["no locked bill", "/close-out/account", (body: any) => { body.lock = null; }],
])("CW-34 a settled job with %s can't count, so an amount missing from it doesn't hide the other jobs' figure", async (_what, suffix, change) => {
  const year = new Date().getUTCFullYear(), paid = paidReads({ paidOn: `${year}-01-01` });
  vi.stubGlobal("fetch", paid);
  const counts = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  vi.stubGlobal("fetch", async (url: string) => {
    const body = structuredClone(await (await paid(url)).json());
    if (url.endsWith("/customer-invoices")) delete body.invoices[0].paidPence;
    if (url.endsWith(suffix)) change(body);
    return response(body);
  });
  const ruledOut = await readJobFacts(job.id, job.tenantId, undefined, true, true);
  expect([ruledOut.payment?.state, ruledOut.checksAvailable, ruledOut.paidExtras, ruledOut.paidExtrasUnknown]).toEqual(["settled", true, undefined, undefined]);
  const second = { ...job, id: "10000000-0000-4000-8000-000000000002" };
  state.jobs = [job, second].map(item => ({ ...item, customerPayment: "settled" }));
  state.facts = { [job.id]: counts, [second.id]: ruledOut };
  expect(renderToStaticMarkup(<Today workspace={workspace}/>)).toContain("Extras kept this year: £1.01");
});
it("CW-34 the paid screen survives a failed refresh after the last penny, and a job that turns out not paid never shows it", async () => {
  vi.stubGlobal("fetch", paidReads());
  const paid = await readJobFacts(job.id, job.tenantId, undefined, true);
  const { paidExtras: _none, ...unpaid } = paid;
  const browser = new EventTarget(); vi.stubGlobal("window", browser); hooks.active = true;
  const render = (facts: JobFacts | undefined) => { hooks.render(); JobPaidMoment({ jobId: job.id, facts }); hooks.flush(); hooks.render(); const shown = JobPaidMoment({ jobId: job.id, facts }); hooks.flush(); return shown !== null; };
  const record = () => browser.dispatchEvent(new CustomEvent("jobguard:invoice-changed", { detail: { jobId: job.id, paidInvoiceId: invoice.id } }));
  expect(render(unpaid)).toBe(false);
  record();
  expect(render(undefined)).toBe(false);
  expect(render(unavailableFacts)).toBe(false);
  expect(render({ ...unpaid, paidExtrasUnknown: true })).toBe(false);
  expect(render(paid)).toBe(true);
  hooks.reset();
  render(unpaid); record();
  expect(render(unpaid)).toBe(false);
  expect(render(paid)).toBe(false); // answered already: nothing left to show
  hooks.reset();
});
it("CW-34 only the V2 Money tab asks for failed reads to be tried again", () => {
  state.factReads = [];
  for (const [tab, planned] of [["money", true], ["money", false], ["work", true]] as const) renderToStaticMarkup(<DesignedJob jobId={job.id} tab={tab} planned={planned}/>);
  expect(state.factReads.map(read => read.retry)).toEqual([true, false, false]);
});
it("CW-34 a failed read is tried again quietly only where that is asked for", async () => {
  const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const retry of [true, false]) {
      vi.stubGlobal("window", new EventTarget());
      let failures = 1; const paid = paidReads();
      const fetch = vi.fn(async (url: string) => url.endsWith("/value") && failures-- > 0 ? response({ code: "UNAVAILABLE" }, 503) : paid(url));
      vi.stubGlobal("fetch", fetch); hooks.active = true; closeOut.v2 = true;
      const render = () => { hooks.render(); const result = actual.useJobFacts(job.tenantId, [job.id], false, retry); hooks.flush(); return result; };
      render();
      await vi.waitFor(() => expect(render()?.[job.id]?.checksAvailable).toBe(false));
      await vi.advanceTimersByTimeAsync(actual.CHECKING_MS);
      if (retry) await vi.waitFor(() => expect(render()?.[job.id]?.paidExtras?.invoiceIds).toEqual([invoice.id]));
      else expect(fetch.mock.calls.filter(([url]) => url.endsWith("/value"))).toHaveLength(1);
      hooks.reset();
    }
  } finally { closeOut.v2 = false; vi.useRealTimers(); }
});
it("uses every saved invoice, including an older outstanding balance", async () => {
  vi.stubGlobal("fetch", reads({ "/customer-invoices": response({ version: 1, environment: "synthetic_demo", jobId: job.id, invoices: [{ ...invoice, id: "10000000-0000-4000-8000-000000000002", balancePence: 108000, paidPence: 0 }, invoice] }) }));
  expect((await readJobFacts(job.id, job.tenantId)).payment?.state).toBe("part_paid");
});
it("treats cancelled acceptance as nothing currently agreed and a failed read as unavailable", async () => {
  vi.stubGlobal("fetch", reads({ "/quotes/acceptance": response({ version: 1, environment: "synthetic_demo", jobId: job.id, activeAcceptance: null }) }));
  expect((await readJobFacts(job.id, job.tenantId)).agreed).toBeNull();
  vi.stubGlobal("fetch", reads({ "/quotes/acceptance": response({}, 503) }));
  const failed = await readJobFacts(job.id, job.tenantId);
  expect(failed.agreed).toBeUndefined(); expect(failed.checksAvailable).toBe(false);
});
it.each([401, 403, 404])("clears all facts after a revoked/reset session (%s)", async status => {
  vi.stubGlobal("fetch", reads({ "/quotes/acceptance": response({}, status) }));
  expect(await readJobFacts(job.id, job.tenantId)).toEqual(unavailableFacts);
});
it("refuses cross-firm job substitution before requesting money", async () => {
  const fetch = reads(); vi.stubGlobal("fetch", fetch);
  await expect(readJobFacts(job.id, "20000000-0000-4000-8000-000000000002")).rejects.toThrow("WRONG_JOB_RESPONSE");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each(["/quotes/acceptance", "/customer-invoices", "/value", "/final-account/lock"])("rejects the wrong job in %s", async route => {
  const normal = reads();
  const original = await (await normal(`/api/jobs/${job.id}${route}`)).json();
  vi.stubGlobal("fetch", reads({ [route]: response({ ...original, jobId: "10000000-0000-4000-8000-000000000002" }) }));
  const result = await readJobFacts(job.id, job.tenantId);
  expect(result.checksAvailable).toBe(false);
  if (route === "/quotes/acceptance") expect(result.agreed).toBeUndefined();
  if (route === "/customer-invoices") expect(result.payment).toBeNull();
});
it("discards a late cross-workspace response, refreshes only matching job events, and cleans up listeners", async () => {
  const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
  const events = new EventTarget(); vi.stubGlobal("window", events);
  let release!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  const normal = reads();
  const fetch = vi.fn((url: string) => url.endsWith("/quotes/acceptance") ? delayed : normal(url));
  vi.stubGlobal("fetch", fetch); hooks.active = true;
  const render = (tenant: string) => { hooks.render(); const result = actual.useJobFacts(tenant, [job.id]); hooks.flush(); return result; };
  expect(render(job.tenantId)).toBeNull();
  await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith("/quotes/acceptance"))).toBe(true));
  expect(render("20000000-0000-4000-8000-000000000002")).toBeNull();
  release(response({ version: 1, environment: "synthetic_demo", jobId: job.id, activeAcceptance: { totalPence: 108000 } }));
  await vi.waitFor(() => expect(render("20000000-0000-4000-8000-000000000002")?.[job.id]).toEqual(unavailableFacts));
  expect(render(job.tenantId)).toBeNull();
  await vi.waitFor(() => expect(render(job.tenantId)?.[job.id]?.agreed).toBe(108000));
  const before = fetch.mock.calls.length;
  events.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId: "other" } }));
  expect(fetch).toHaveBeenCalledTimes(before);
  for (const event of ["focus", "job-saved", "job-lifecycle-changed", "jobguard:invoice-changed"]) {
    events.dispatchEvent(event === "focus" ? new Event(event) : new CustomEvent(event, { detail: event === "job-lifecycle-changed" ? job.id : { jobId: job.id } }));
    expect(render(job.tenantId)).toBeNull();
    await vi.waitFor(() => expect(render(job.tenantId)?.[job.id]?.agreed).toBe(108000));
  }
  hooks.reset(); const after = fetch.mock.calls.length;
  events.dispatchEvent(new Event("focus")); expect(fetch).toHaveBeenCalledTimes(after);
});

it("rejects a supplied foreign tenant even when the job ID matches", async () => {
  vi.stubGlobal("fetch", reads({ "/quotes/acceptance": response({ version: 1, environment: "synthetic_demo", jobId: job.id, tenantId: "20000000-0000-4000-8000-000000000002", activeAcceptance: { totalPence: 999999 } }) }));
  const result = await readJobFacts(job.id, job.tenantId);
  expect(result.agreed).toBeUndefined(); expect(result.checksAvailable).toBe(false);
});
it.each(["pending", "failed", "completed"] as const)("renders a %s Final Check on overview with the same interpretation as Today", status => {
  const blocker = projectBillCheck(lock(status, status === "pending" ? "FINAL_CHECK_NOT_COMPLETE" : status === "failed" ? "FINAL_CHECK_FAILED" : null), job.id, job.tenantId);
  const html = renderToStaticMarkup(<Overview site="Site" detail={{ job: detailJob, summary: job, value: null, checks: blocker ? 1 : 0, photo: "", facts: { ...facts, blocker }, attentionReasons: blocker ? [blocker] : [], attentionComplete: true }}/>);
  if (blocker) { expect(html).toContain(blocker); expect(html).toContain(`/jobs/${job.id}/work#final-account-title`); }
  else expect(html).not.toContain("this bill stays locked");
});

it("paid main bill still flags an approved unbilled catch", () => {
  const catchId = "30000000-0000-4000-8000-000000000001";
  const value = { version: "job-value.v1", environment: "synthetic_demo", jobId: job.id, approvedExtras: { pence: 15000 }, invoicedGross: { pence: 108000 }, recordedGross: { pence: 108000 }, outstandingGross: { pence: 0 }, pendingExtras: [], foundAfterLock: [], catchAttention: [{ id: catchId, description: "Painted the kitchen ceiling", revisionId: catchId, revision: 1, pence: 15000, status: "ready_to_invoice", href: `/jobs/${job.id}/work#variation-${catchId}` }] } as NonNullable<JobFacts["value"]>;
  const paid = { ...facts, payment: { state: "paid", label: "Customer paid", paymentStatus: "Paid", invoiceCount: 1 } as const, value };
  state.jobs = [{ ...job, status: "live" }]; state.facts = { [job.id]: paid }; state.decisions = emptyDecisions;
  const html = renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(html).toContain("£150.00 net approved extra not yet invoiced");
  expect(html).toContain(`/jobs/${job.id}/work#variation-${catchId}`);
  expect(html).not.toContain("£150 owed");
});
it("loading Today is not a failed check", () => {
  state.jobs = [job]; state.facts = null; state.decisions = null;
  const html = renderToStaticMarkup(<Today workspace={workspace}/>);
  expect(html).toContain("Loading job checks");
  expect(html).not.toContain("Some job checks could not be loaded");
});

it("paid saved invoices offer the money trail without claiming site completion", () => {
 const saved = { ...facts, payment: { state: "paid", label: "Customer paid", paymentStatus: "Paid", invoiceCount: 1 } as const };
 const html = renderToStaticMarkup(<Overview site="Site" detail={{ job: { ...detailJob, status: "live" }, summary: job, value: null, checks: 0, photo: "", facts: saved, attentionComplete: true }}/>);
 expect(html).toContain("See the money trail");
 expect(html).toContain("Payment alone does not confirm that site work is finished");
 expect(html).not.toContain("Record the work");
});
it.each(["credited", "zero_balance", "settled", "unpaid"] as const)("does not infer payment from %s", state => {
 const saved = { ...facts, payment: { state, label: state, paymentStatus: state, invoiceCount: 1 } };
 const html = renderToStaticMarkup(<Overview site="Site" detail={{ job: { ...detailJob, status: "live" }, summary: job, value: null, checks: 0, photo: "", facts: saved, attentionComplete: true }}/>);
 expect(html).not.toContain("Customer invoices paid");
});
it("validates catch fields and keeps unknown amounts separate from proposals and approvals", () => {
 const id = "30000000-0000-4000-8000-000000000001";
 const base = { id, description: "Ceiling", revisionId: null, revision: null, pence: null, href: `/jobs/${job.id}/work#variation-${id}` };
 expect(catchLabel({ ...base, status: "needs_price" })).toBe("Needs a price: Ceiling");
 expect(catchLabel({ ...base, status: "needs_approval", revisionId: id, revision: 1, pence: 15000 })).toContain("£150.00 net proposed price awaiting approval");
 const value = { version: "job-value.v1", environment: "synthetic_demo", jobId: job.id, approvedExtras: { pence: null }, invoicedGross: { pence: null }, recordedGross: { pence: null }, outstandingGross: { pence: null }, pendingExtras: [], foundAfterLock: [{ ...base, sourceSignalId: id, approved: false }], catchAttention: [{ ...base, status: "needs_price" }] };
 expect(jobValueV1.parse(value).foundAfterLock).toHaveLength(1);
 expect(jobValueV1.safeParse({ ...value, catchAttention: [{ ...base, status: "ready_to_invoice" }] }).success).toBe(false);
 expect(jobValueV1.safeParse({ ...value, foundAfterLock: [{ ...base, sourceSignalId: "bad", approved: true }] }).success).toBe(false);
});
it("completed failed Today reads remain explicit and never produce an all-clear", () => {
 state.jobs = [job]; state.facts = { [job.id]: unavailableFacts }; state.decisions = emptyDecisions;
 const html = renderToStaticMarkup(<Today workspace={workspace}/>);
 expect(html).toContain("Some job checks could not be loaded");
 expect(html).not.toContain("Loading job checks"); expect(html).not.toContain("No immediate action");
});
it("catch actions retain independent decision and bill blocker links", () => {
 const id = "30000000-0000-4000-8000-000000000001";
 const value = jobValueV1.parse({ version: "job-value.v1", environment: "synthetic_demo", jobId: job.id, approvedExtras: { pence: null }, invoicedGross: { pence: null }, recordedGross: { pence: null }, outstandingGross: { pence: null }, pendingExtras: [], catchAttention: [{ id, description: "Ceiling", revisionId: null, revision: null, pence: null, status: "needs_price", href: `/jobs/${job.id}/work#variation-${id}` }] });
 const decisions = { ...emptyDecisions, decisions: [{ id, jobId: job.id, jobLabel: job.title, title: "Decision", detail: "Review", classification: "mandatory" as const, resolution: "open" }] };
 const result = attentionJobs([job], decisions, { [job.id]: { ...facts, value, blocker: "Waiting for the Final Check" } })[0]!;
 expect(result.links.map(row => row.href)).toEqual([`/jobs/${job.id}/work#variation-${id}`, `/jobs/${job.id}/work#final-account-title`, `/jobs/${job.id}/work#final-account-title`]);
 expect(result.reasons).toHaveLength(3);
});
it.each(["foundAfterLock", "catchAttention"])("rejects a foreign catch link in %s", async field => {
 const normal = reads(), raw = await (await normal(`/api/jobs/${job.id}/value`)).json();
 const id = "30000000-0000-4000-8000-000000000001";
 const row = field === "foundAfterLock" ? { id, description: "Ceiling", revisionId: null, revision: null, pence: null, approved: false, sourceSignalId: id, href: `/jobs/other/work#variation-${id}` } : { id, description: "Ceiling", revisionId: null, revision: null, pence: null, status: "needs_price", href: `/jobs/other/work#variation-${id}` };
 vi.stubGlobal("fetch", reads({ "/value": response({ ...raw, [field]: [row] }) }));
 const result = await readJobFacts(job.id, job.tenantId);
 expect(result.value).toBeNull(); expect(result.checksAvailable).toBe(false);
});

it("attention reads distinguish initial progress, successful empty results and completed failure", async () => {
 const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
 const events = new EventTarget(); vi.stubGlobal("window", events);
 let release!: (value: Response) => void;
 const delayed = new Promise<Response>(resolve => { release = resolve; });
 vi.stubGlobal("fetch", vi.fn(() => delayed)); hooks.active = true;
 const render = () => { hooks.render(); const result = actual.useAttention(workspace, [], {}); hooks.flush(); return result; };
 expect(render()).toMatchObject({ loading: true, failed: false, complete: false, items: [] });
 release(response(emptyDecisions));
 await vi.waitFor(() => expect(render()).toMatchObject({ loading: false, failed: false, complete: true, items: [] }));
 vi.stubGlobal("fetch", vi.fn(async () => response({}, 503)));
 events.dispatchEvent(new Event("focus"));
 expect(render()).toMatchObject({ loading: true, failed: false, complete: false });
 await vi.waitFor(() => expect(render()).toMatchObject({ loading: false, failed: true, complete: false }));
});
it("obsolete fact reads are aborted when the workspace changes", async () => {
 const actual = await vi.importActual<typeof import("./designed-ui")>("./designed-ui");
 vi.stubGlobal("window", new EventTarget());
 const signals: AbortSignal[] = [];
 vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => {
  signals.push(options.signal as AbortSignal);
  return new Promise<Response>(() => {});
 })); hooks.active = true;
 const render = (tenant: string) => { hooks.render(); const result = actual.useJobFacts(tenant, [job.id]); hooks.flush(); return result; };
 expect(render(job.tenantId)).toBeNull();
 expect(signals[0]?.aborted).toBe(false);
 expect(render("20000000-0000-4000-8000-000000000002")).toBeNull();
 expect(signals[0]?.aborted).toBe(true);
 expect(signals[1]?.aborted).toBe(false);
});

it("starts /jobs/new with empty own-job text and a separate example hint",()=>{
  const html=renderToStaticMarkup(<DesignedNewJob/>);
  expect(html).toMatch(/<textarea[^>]*placeholder=/);
  expect(html).toMatch(/<textarea[^>]*><\/textarea>/);
  expect(html).toContain("Describe your own job. The example is a hint only.");
});

it.each(["draft", "quoting", "accepted", "live", "invoiced", "paid", "lost"] as const)("offers discard only in draft Overview (%s)", status => {
  const html = renderToStaticMarkup(<Overview site="Site" detail={{ job: { ...detailJob, status }, summary: job, value: null, checks: 0, photo: "" }}/>);
  expect(html.includes("Discard this draft")).toBe(status === "draft");
  expect(html).not.toContain("Yes, discard it");
});
it.each([["1", "pilot_no_charge", false], ["1", "synthetic_demo", true], ["", "synthetic_demo", true]] as const)(
  "Money with switch %s in %s links to Business value: %s", (local, env, shown) => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
    try {
      const html = renderToStaticMarkup(<MoneyPage/>);
      expect(html).toContain("What should I trust?");
      expect(html.includes('href="/value"')).toBe(shown);
    } finally { vi.unstubAllEnvs(); }
  });
