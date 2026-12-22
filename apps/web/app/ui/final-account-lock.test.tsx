import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FinalAccountLock, LOCK_INPUT_REFUSED, LOCK_LOAD_FAILED, LOCK_SAVE_REFUSED, LOCK_SAVED_NOT_SHOWN, lockErrorCode, lockRefusalCode } from "./final-account-lock";
import { PilotModeProvider } from "./pilot-mode";
vi.mock("@jobguard/api/final-account-contracts", () => import("../../../api/src/final-account.contracts.js"));
vi.mock("./customer-invoices", () => ({ CustomerInvoices: () => null, invoiceGuardMessages: {
 FINAL_ACCOUNT_LOCK_REQUIRED: "Complete the final account first",
 FINAL_CHECK_NOT_COMPLETE: "Complete Works' final check is still running",
 FINAL_CHECK_FAILED: "Complete Works' final check could not finish, so this bill stays locked",
} }));
vi.mock("./customer-payment-status", () => ({ INVOICE_CHANGED_EVENT: "invoice-changed" }));
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
    reset() { for (const slot of slots) slot?.cleanup?.(); cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index]!.value, (value: unknown) => { slots[index]!.value = value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) slots[index] = { value: fn, deps };
      return slots[index]!.value;
    },
    useEffect(fn: () => (() => void) | void, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) {
        slots[index] = { deps };
        effects.push(() => { old?.cleanup?.(); slots[index]!.cleanup = fn() || undefined; });
      }
    },
  };
});
// Q153: these renders call components outside React, so the V2 close-out context comes from this flag (main page by default).
const closeOut = vi.hoisted(() => ({ v2: false }));
vi.mock("./close-out-route", async original => ({ ...await original<typeof import("./close-out-route")>(), useV2CloseOut: () => closeOut.v2 }));
vi.mock("react", async importOriginal => ({ ...await importOriginal<typeof React>(), ...hooks }));
beforeEach(() => { vi.stubGlobal("window", new EventTarget()); vi.stubGlobal("document", Object.assign(new EventTarget(), {visibilityState:"visible"})); });
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });



const jobId = "18000000-0000-4000-8000-000000000001", scopeItemId = "18000000-0000-4000-8000-000000000003";
const account = { id: "18000000-0000-4000-8000-000000000002", revision: 1, sourceHash: "a".repeat(64), taxPolicyVersion: "candidate_m1_standard_v1",
 totals: { net: { pence: 90000, currency: "GBP" as const }, tax: { pence: 18000, currency: "GBP" as const }, total: { pence: 108000, currency: "GBP" as const } },
 issueBlocked: true, findings: [], proof: [], pending: [], lines: [{ kind: "baseline" as const, sourceId: scopeItemId, scopeItemId, commercialRevisionId: scopeItemId, approvalId: null, description: "Paint walls", netPence: 90000 }] };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function setup(termsAccepted: boolean, disposed: boolean) {
 vi.stubGlobal("React", React);
 const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: "final-account-lock.view.v1", jobId, account,
  lock: null, captures: [], dispositions: disposed ? [{ scopeItemId, disposition: "done" }] : [], termsAccepted, checkStatus: null, invoiceGuard: "FINAL_ACCOUNT_LOCK_REQUIRED" }) });
 vi.stubGlobal("fetch", fetch);
 const changed = vi.fn(async () => {});
 const render = (id = jobId) => { hooks.render(); const tree = FinalAccountLock({ jobId: id, account, onChanged: changed }); hooks.effects(); return tree; };
 render(); await tick();
 return { render, fetch };
}
function find(node: React.ReactNode, label: string): React.ReactElement<Record<string, unknown>> | undefined {
 if (Array.isArray(node)) return node.map(child => find(child, label)).find(Boolean);
 if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
 if (node.type === "button" && node.props.children === label) return node;
 return find(node.props.children as React.ReactNode, label);
}
it("after Done and terms, stale proof still refuses completion and names the rebuild action", async () => {
 const { render, fetch } = await setup(true, true);
 const tree = render(), markup = renderToStaticMarkup(tree);
 expect(find(tree, "Complete final account")!.props.disabled).toBe(true);
 expect(find(tree, "Accept final check terms")!.props.disabled).toBe(true);
 expect(markup).toContain("Final check terms accepted.");
 expect(markup).toContain("Update with approved extras” to include the saved proof");
 expect(fetch).toHaveBeenCalledTimes(1); // Explaining a guard never changes the bill.
});
it("unreviewed scope and missing terms each explain why completion is disabled", async () => {
 const { render } = await setup(false, false);
 const tree = render(), markup = renderToStaticMarkup(tree);
 expect(find(tree, "Complete final account")!.props.disabled).toBe(true);
 expect(find(tree, "Accept final check terms")!.props.disabled).toBe(false);
 expect(markup).toContain("Choose Done, Removed or Deferred for every accepted line");
 expect(markup).toContain("Press “Accept final check terms” before completing");
 // CW-12: the found-money words sit above the versioned terms, which are unchanged.
 expect(markup).toContain("Final Check: money you might be missing");
 expect(markup).toContain("We look for work you did and didn&#x27;t bill. You pay only if it&#x27;s recovered.");
 expect(markup).toContain("may earn the success fee on paid recoveries that qualify.");
});

it("PILOT-FC-TERMS: a pilot firm reads the pilot wording, not the practice terms or the fee line, and still accepts the same terms", async () => {
 const { render, fetch } = await setup(false, false);
 renderToStaticMarkup(<PilotModeProvider pilot>{null}</PilotModeProvider>);
 try {
  const tree = render(), markup = renderToStaticMarkup(tree);
  expect(markup).toContain("Pilot: Final Check looks through this job&#x27;s records for work you did but didn&#x27;t bill. It compares them with your completed final account. Nothing is charged for it during the pilot.");
  expect(markup).not.toMatch(/practice|made-up|success fee|pay only if/iu);
  expect(markup).toContain("Final Check: money you might be missing");
  (find(tree, "Accept final check terms")!.props.onClick as () => void)(); await tick();
  const sent = fetch.mock.calls.map(call => (call[1] as { body?: unknown } | undefined)?.body).filter((body): body is string => typeof body === "string")
   .map(body => JSON.parse(body) as { version?: string; termsVersion?: string }).filter(body => body.version === "final-check-terms.accept.v1");
  expect(sent.map(body => body.termsVersion)).toEqual(["synthetic_final_check_terms.v1"]);
 } finally { renderToStaticMarkup(<PilotModeProvider pilot={false}>{null}</PilotModeProvider>); }
});

it.each(["pending","failed","completed"])("saved %s status replaces unconditional running text",async state=>{
 const {render,fetch}=await setup(true,true);
 fetch.mockResolvedValue({ok:true,json:async()=>({version:"final-account-lock.view.v1",jobId,account,lock:{id:scopeItemId,finalAccountRevisionId:account.id,sourceHash:account.sourceHash,lockedAt:"2026-11-13T00:00:00Z"},captures:[],dispositions:[],termsAccepted:true,checkStatus:state,invoiceGuard:state==="completed"?null:state==="failed"?"FINAL_CHECK_FAILED":"FINAL_CHECK_NOT_COMPLETE"})});
 window.dispatchEvent(new CustomEvent("jobguard:final-check-changed",{detail:{jobId}}));await tick();
 const markup=renderToStaticMarkup(render());expect(markup).toContain('data-testid="final-check-state"');
 if(state==="pending")expect(markup).toContain("Running Complete Works");else expect(markup).not.toContain("still running");
 if(state==="completed")expect(markup).toContain("final check is complete");
});

// Legacy lock-check rows are not the Final Check run status: no row can mean
// processing is still underway, and failed rows must keep the invoice guard.
it.each([null, "pending", "failed"])("keeps the lock progress text for a %s reconciliation row without allowing invoices", async checkStatus => {
 const {render,fetch}=await setup(true,true);
 const invoiceGuard=checkStatus==="failed"?"FINAL_CHECK_FAILED":"FINAL_CHECK_NOT_COMPLETE";
 fetch.mockResolvedValue({ok:true,json:async()=>({version:"final-account-lock.view.v1",jobId,account,
  lock:{id:scopeItemId,finalAccountRevisionId:account.id,sourceHash:account.sourceHash,lockedAt:"2026-11-13T00:00:00Z"},
  captures:[],dispositions:[],termsAccepted:true,checkStatus,invoiceGuard})});
 window.dispatchEvent(new CustomEvent("jobguard:final-check-changed",{detail:{jobId}}));await tick();
 const tree=render(),markup=renderToStaticMarkup(tree);
 expect(markup).toContain("Running Complete Works&#x27; final check");
 expect(markup).not.toContain("status is unavailable");
 const invoices=(node:React.ReactNode):React.ReactElement<Record<string,unknown>>|undefined=>{
  if(Array.isArray(node))return node.map(invoices).find(Boolean);
  if(!React.isValidElement<Record<string,unknown>>(node))return undefined;
  if(node.props.lockGuard)return node;
  return invoices(node.props.children as React.ReactNode);
 };
 expect(invoices(tree)?.props.lockGuard).toMatchObject({code:invoiceGuard});
});

async function pendingLockRead() {
 const { render, fetch } = await setup(true, true);
 const saved = await fetch.mock.results[0]!.value;
 let release!: (response: unknown) => void;
 let signal!: AbortSignal;
 fetch.mockImplementationOnce((_path: string, init: { signal: AbortSignal }) => {
  signal = init.signal;
  return new Promise(resolve => { release = resolve; });
 });
 window.dispatchEvent(new Event("focus"));
 return { render, fetch, saved, release, signal };
}
it("ignores a superseded same-job lock failure without aborting the read", async () => {
 const { render, saved, release, signal } = await pendingLockRead();
 window.dispatchEvent(new Event("focus")); await tick();
 expect(signal.aborted).toBe(false);
 release({ ok: false, json: async () => ({ code: "STALE_FAILURE" }) }); await tick();
 expect(renderToStaticMarkup(render())).not.toContain("STALE_FAILURE");
 expect(saved.ok).toBe(true);
});
it("ignores an unmounted same-job lock read without aborting it", async () => {
 const { render, release, signal } = await pendingLockRead();
 hooks.unmount();
 expect(signal.aborted).toBe(false);
 release({ ok: false, json: async () => ({ code: "UNMOUNTED_FAILURE" }) }); await tick();
 expect(renderToStaticMarkup(render())).not.toContain("UNMOUNTED_FAILURE");
});
it("still aborts the current lock read when the job changes", async () => {
 const { render, release, signal } = await pendingLockRead();
 render("22222222-2222-4222-8222-222222222222");
 expect(signal.aborted).toBe(true);
 release({ ok: false, json: async () => ({ code: "OLD_JOB_FAILURE" }) }); await tick();
 expect(renderToStaticMarkup(render())).not.toContain("OLD_JOB_FAILURE");
});
it("a refresh that fails with a server fault keeps the bill on screen and says so in plain words", async () => {
 const { render, release } = await pendingLockRead();
 release({ ok: false, status: 500, json: async () => ({ code: "INTERNAL" }) }); await tick();
 const html = renderToStaticMarkup(render());
 expect(html).toContain(LOCK_LOAD_FAILED.replace("'", "&#x27;")); expect(html).not.toContain("INTERNAL");
 expect(html).toContain("Final account review");
});
it("only a refusal the screen explains keeps its code; crashes, proxies and bad bodies get plain words", async () => {
 const answer = (status: number, body: string) => lockRefusalCode(new Response(body, { status }));
 expect(await answer(409, '{"code":"STALE_REVISION"}')).toBe("STALE_REVISION");
 expect(await answer(409, '{"code":"FINAL_CHECK_NOT_COMPLETE"}')).toBe("FINAL_CHECK_NOT_COMPLETE");
 expect(await answer(409, '{"code":"V2_STAGE_DRAFT_OPEN"}')).toBe("V2_STAGE_DRAFT_OPEN");
 for (const [status, body] of [[500, '{"code":"DATABASE_UNAVAILABLE"}'], [503, "<html>Bad gateway</html>"], [400, "not json"], [403, '{"code":"INTERNAL"}'], [409, '{"code":"<b>x</b>"}'], [409, "{}"], [403, '{"code":"FORBIDDEN"}']] as const)
  expect(await answer(status, body)).toBeNull();
});
it("ignores a superseded successful lock snapshot that arrives after the latest read", async () => {
 const { render, saved, release, signal } = await pendingLockRead();
 window.dispatchEvent(new Event("focus")); await tick();
 const stale = { ...await saved.json(), termsAccepted: false };
 release({ ok: true, json: async () => stale }); await tick();
 expect(signal.aborted).toBe(false);
 expect(renderToStaticMarkup(render())).toContain("Final check terms accepted.");
});

type Capture = {
 id: string;
 description: string;
 state: "draft" | "priced" | "approved" | "rejected" | "withdrawn";
 origin: "final_review";
 netPence: number | null;
};
const draft: Capture = { id: jobId, description: "Ceiling repair", state: "draft", origin: "final_review", netPence: null };
const priced: Capture = { id: scopeItemId, description: "Moved radiator", state: "priced", origin: "final_review", netPence: 22000 };

async function setupReady(captures: Capture[] = [], onRebuild = vi.fn(async () => {})) {
 vi.stubGlobal("React", React);
 const readyAccount = { ...account, issueBlocked: false };
 const snapshot = { version: "final-account-lock.view.v1", jobId, account: readyAccount, lock: null, captures,
  dispositions: [{ scopeItemId, disposition: "done" }], termsAccepted: true, checkStatus: null, invoiceGuard: "FINAL_ACCOUNT_LOCK_REQUIRED" };
 const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => snapshot });
 vi.stubGlobal("fetch", fetch);
 const props = { jobId, account: readyAccount, onChanged: vi.fn(async () => {}), onRebuild };
 const render = () => { hooks.render(); const tree = FinalAccountLock(props); hooks.effects(); return tree; };
 render(); await tick();
 return { render, fetch, onRebuild, snapshot };
}

function leaveOffCheckbox(node: React.ReactNode, description: string): React.ReactElement<Record<string, unknown>> | undefined {
 if (Array.isArray(node)) return node.map(child => leaveOffCheckbox(child, description)).find(Boolean);
 if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
 const children = node.props.children;
 if (node.type === "label" && Array.isArray(children) && children.includes(`Leave "${description}" off this bill on purpose`)) {
  return children.find(child => React.isValidElement(child) && child.type === "input");
 }
 return leaveOffCheckbox(children as React.ReactNode, description);
}

it.each([[draft, "Needs a price"], [priced, "£220.00 — not approved yet"]] as const)("blocks completion for a $state extra and names its next step", async (capture, status) => {
 const { render } = await setupReady([capture]);
 const tree = render();
 expect(find(tree, "Complete final account")!.props.disabled).toBe(true);
 expect(renderToStaticMarkup(tree)).toContain(status);
 expect(leaveOffCheckbox(tree, capture.description)).toBeDefined();
});

it("requires every waiting extra to be ticked and drops ticks for extras that stop waiting", async () => {
 const { render, fetch, snapshot } = await setupReady([draft, priced]);
 const tickOff = (description: string) => {
  (leaveOffCheckbox(render(), description)!.props.onChange as (event: unknown) => void)({ target: { checked: true } });
 };
 tickOff(draft.description);
 expect(find(render(), "Complete final account")!.props.disabled).toBe(true);
 tickOff(priced.description);
 expect(find(render(), "Complete final account")!.props.disabled).toBe(false);

 fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, captures: [draft] }) });
 window.dispatchEvent(new Event("focus")); await tick(); render();
 window.dispatchEvent(new Event("focus")); await tick();
 expect(leaveOffCheckbox(render(), priced.description)!.props.checked).toBe(false);
 expect(leaveOffCheckbox(render(), draft.description)!.props.checked).toBe(true);
 expect(find(render(), "Complete final account")!.props.disabled).toBe(true);
});

it("does not block completion for approved, rejected or withdrawn captures", async () => {
 const captures: Capture[] = [
  { ...priced, state: "approved" },
  { ...draft, state: "rejected" },
  { ...priced, id: account.id, state: "withdrawn" },
 ];
 const { render } = await setupReady(captures);
 const tree = render();
 expect(renderToStaticMarkup(tree)).not.toContain("Extras not on this bill yet");
 expect(find(tree, "Complete final account")!.props.disabled).toBe(false);
});

it.each([[409, "STALE_REVISION"], [400, "INVALID_FINAL_ACCOUNT_LOCK_INPUT"]])("handles %s %s from the lock", async (status, code) => {
 const { render, fetch, onRebuild } = await setupReady();
 fetch.mockResolvedValueOnce({ ok: false, status, json: async () => ({ code }) });
 (find(render(), "Complete final account")!.props.onClick as () => void)();
 await tick();
 const tree = render();
 const markup = renderToStaticMarkup(tree);
 if (code === "STALE_REVISION") expect(markup).toContain(`data-error-code="${code}"`);
 else {
  // The builder reads the sentence; the code stays only in data-error-code, never in the text they see.
  expect(markup).toContain("Check the extra: give it a description"); expect(markup).toContain(`data-error-code="${code}"`);
  expect(markup.replace(/ data-error-code="[^"]*"/gu, "")).not.toContain(code);
 }
 const rebuild = find(tree, "Update the bill with approved extras");
 if (code === "STALE_REVISION") {
  expect(markup).toContain("You approved a change after this bill was built. Update the bill, check the new total, then press Complete final account again.");
  expect(markup).not.toContain(">STALE_REVISION<");
  expect(onRebuild).not.toHaveBeenCalled();
  (rebuild!.props.onClick as () => void)();
  await tick();
  expect(onRebuild).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
 } else {
  expect(markup).toContain(`>${LOCK_INPUT_REFUSED}<`);
  expect(rebuild).toBeUndefined();
 }
});

describe("Q153: on a V2 job page", () => {
 beforeEach(() => { closeOut.v2 = true; });
 afterEach(() => { closeOut.v2 = false; });
 const posts = (fetch: ReturnType<typeof vi.fn>) => fetch.mock.calls.filter(([, init]) => init?.method === "POST");
 it("sends disposition, terms and lock to V2's close-out route with main's command bodies, and reads from V2's close-out read", async () => {
  const { render, fetch } = await setupReady();
  expect(fetch.mock.calls[0]![0]).toBe(`/api/jobs/${jobId}/close-out/account`);
  expect(fetch.mock.calls.map(([path]) => path).filter(path => String(path).includes("/final-account"))).toEqual([]);
  (find(render(), "Complete final account")!.props.onClick as () => void)(); await tick();
  const lock = posts(fetch);
  expect(lock.map(([path]) => path)).toEqual([`/api/jobs/${jobId}/close-out/account`]);
  expect(JSON.parse(lock[0]![1].body)).toMatchObject({ version: "final-account.lock.v1", finalAccountRevisionId: account.id, expectedRevision: 1 });
  // A fresh mount: the first render's hook state (terms already accepted) must not carry over.
  hooks.reset();
  const { render: fresh, fetch: second } = await setup(false, false);
  expect(find(fresh(), "Accept final check terms")!.props.disabled).toBe(false);
  (find(fresh(), "Accept final check terms")!.props.onClick as () => void)(); await tick();
  expect(posts(second).map(([path, init]) => [path, JSON.parse(init.body).version])).toEqual([[`/api/jobs/${jobId}/close-out/account`, "final-check-terms.accept.v1"]]);
  const select = (node: React.ReactNode): React.ReactElement<Record<string, unknown>> | undefined => {
   if (Array.isArray(node)) return node.map(select).find(Boolean);
   if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
   return node.type === "select" ? node : select(node.props.children as React.ReactNode);
  };
  (select(fresh())!.props.onChange as (event: unknown) => void)({ target: { value: "done" } }); await tick();
  expect(posts(second).at(-1)![0]).toBe(`/api/jobs/${jobId}/close-out/account`);
  expect(JSON.parse(posts(second).at(-1)![1].body)).toMatchObject({ version: "final-account.disposition.v1", scopeItemId, disposition: "done" });
  expect(posts(fetch).concat(posts(second)).some(([path]) => String(path).includes("/final-account/"))).toBe(false);
 });
 it("names an open deposit or stage draft and links to the payment schedule", async () => {
  const { render, fetch } = await setupReady();
  fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ code: "V2_STAGE_DRAFT_OPEN" }) });
  (find(render(), "Complete final account")!.props.onClick as () => void)(); await tick();
  const markup = renderToStaticMarkup(render());
  expect(markup).toContain("A deposit or stage draft is still open. Issue it or withdraw it in the payment schedule, then complete the final account.");
  expect(markup).toContain(`href="/jobs/${jobId}/money#payment-schedule-heading"`);
  expect(markup).toContain('data-error-code="V2_STAGE_DRAFT_OPEN"');
 });
 it("names the owner-only refusal", async () => {
  const { render, fetch } = await setupReady();
  fetch.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ code: "WORK_PLAN_EDITOR_REQUIRED" }) });
  (find(render(), "Complete final account")!.props.onClick as () => void)(); await tick();
  const markup = renderToStaticMarkup(render());
  expect(markup).toContain("Only the firm&#x27;s owner can build, review or complete the final account.");
 });
 it("adds a forgotten line at final review through V2's close-out route, with main's command body", async () => {
  const { render, fetch } = await setupReady();
  const inputs = (node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] => {
   if (Array.isArray(node)) return node.flatMap(inputs);
   if (!React.isValidElement<Record<string, unknown>>(node)) return [];
   return node.type === "input" ? [node] : inputs(node.props.children as React.ReactNode);
  };
  const [description, price] = inputs(render());
  (description!.props.onChange as (event: unknown) => void)({ target: { value: "Forgotten skirting" } });
  (price!.props.onChange as (event: unknown) => void)({ target: { value: "30" } });
  const add = find(render(), "Add final-review extra")!;
  expect(add.props.disabled).toBe(false);
  (add.props.onClick as () => void)(); await tick();
  const sent = posts(fetch);
  expect(sent).toHaveLength(1);
  const [path, init] = sent[0]!;
  expect(path).toBe(`/api/jobs/${jobId}/close-out/account`);
  expect(JSON.parse(init.body)).toMatchObject({ version: "final-review-extra.v1", description: "Forgotten skirting",
   captureText: "Forgotten skirting", price: { quantity: "1", unit: "item", unitRatePence: 3000, direction: "addition" } });
 });
 it("says a saved extra was saved when only the refresh after it failed, and offers a re-read, never a second add", async () => {
  const { render, fetch, snapshot } = await setupReady();
  const inputs = (node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] => {
   if (Array.isArray(node)) return node.flatMap(inputs);
   if (!React.isValidElement<Record<string, unknown>>(node)) return [];
   return node.type === "input" ? [node] : inputs(node.props.children as React.ReactNode);
  };
  const type = (index: number, value: string) => (inputs(render())[index]!.props.onChange as (event: unknown) => void)({ target: { value } });
  type(0, "Forgotten skirting"); type(1, "30");
  // The save works; every read after it fails until the builder reloads.
  fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
  fetch.mockImplementation(async () => new Response(JSON.stringify({ code: "DATABASE_UNAVAILABLE" }), { status: 503 }));
  (find(render(), "Add final-review extra")!.props.onClick as () => void)(); await tick(); await tick();
  const html = renderToStaticMarkup(<>{render()}</>);
  expect(html).toContain(LOCK_SAVED_NOT_SHOWN.replace("'", "&#x27;"));
  expect(html).not.toContain("Nothing was changed");
  expect(find(render(), "Reload the bill")).toBeDefined();
  expect(find(render(), "Add final-review extra")!.props.disabled, "the form waits until the bill is read").toBe(true);
  // Delta P2: another failed read (a focus refresh) keeps the warning instead of "Nothing was changed".
  (find(render(), "Reload the bill")!.props.onClick as () => void)(); await tick(); await tick();
  expect(renderToStaticMarkup(<>{render()}</>)).toContain(LOCK_SAVED_NOT_SHOWN.replace("'", "&#x27;"));
  expect(posts(fetch)).toHaveLength(1);
  fetch.mockImplementation(async () => ({ ok: true, json: async () => snapshot }));
  (find(render(), "Reload the bill")!.props.onClick as () => void)(); await tick(); await tick();
  expect(renderToStaticMarkup(<>{render()}</>)).not.toContain(LOCK_SAVED_NOT_SHOWN.replace("'", "&#x27;"));
  expect(find(render(), "Add final-review extra")).toBeDefined();
 });
 it("says a refusal without words saved nothing, rather than that it couldn't be confirmed", async () => {
  const { render, fetch } = await setupReady();
  const inputs = (node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] => {
   if (Array.isArray(node)) return node.flatMap(inputs);
   if (!React.isValidElement<Record<string, unknown>>(node)) return [];
   return node.type === "input" ? [node] : inputs(node.props.children as React.ReactNode);
  };
  const type = (index: number, value: string) => (inputs(render())[index]!.props.onChange as (event: unknown) => void)({ target: { value } });
  type(0, "Forgotten skirting"); type(1, "30");
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "SOMETHING_NEW" }), { status: 422 }));
  (find(render(), "Add final-review extra")!.props.onClick as () => void)(); await tick(); await tick();
  expect(renderToStaticMarkup(<>{render()}</>)).toContain(LOCK_SAVE_REFUSED.replace("'", "&#x27;"));
 });
 it("retries a forgotten line whose response was lost with the same command, so the saved extra replays instead of a second one", async () => {
  const { render, fetch } = await setupReady();
  const inputs = (node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] => {
   if (Array.isArray(node)) return node.flatMap(inputs);
   if (!React.isValidElement<Record<string, unknown>>(node)) return [];
   return node.type === "input" ? [node] : inputs(node.props.children as React.ReactNode);
  };
  const type = (index: number, value: string) => (inputs(render())[index]!.props.onChange as (event: unknown) => void)({ target: { value } });
  const add = async () => { (find(render(), "Add final-review extra")!.props.onClick as () => void)(); await tick(); };
  type(0, "Forgotten skirting"); type(1, "30");
  fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await add();
  await add();
  const bodies = () => posts(fetch).map(([, init]) => JSON.parse(init.body) as { commandId: string; scopeItemId: string; description: string });
  expect(bodies()).toHaveLength(2);
  expect(bodies()[1]!.commandId).toBe(bodies()[0]!.commandId);
  expect(bodies()[1]!.scopeItemId).toBe(bodies()[0]!.scopeItemId);
  // Once saved, the next line is a new extra with its own command.
  type(0, "Forgotten threshold strip"); type(1, "12");
  await add();
  expect(bodies()).toHaveLength(3);
  expect(bodies()[2]!.description).toBe("Forgotten threshold strip");
  expect(bodies()[2]!.commandId).not.toBe(bodies()[0]!.commandId);
 });
});

it("keeps a stable code on the error for tests and support while the builder reads the plain sentence", () => {
  expect(lockErrorCode(LOCK_INPUT_REFUSED)).toBe("INVALID_FINAL_ACCOUNT_LOCK_INPUT");
  expect(lockErrorCode(LOCK_LOAD_FAILED)).toBe("FINAL_ACCOUNT_LOAD_FAILED");
  expect(lockErrorCode(LOCK_SAVE_REFUSED)).toBe("FINAL_ACCOUNT_SAVE_REFUSED");
  expect(lockErrorCode(LOCK_SAVED_NOT_SHOWN)).toBe("FINAL_ACCOUNT_SAVED_NOT_SHOWN");
  expect(lockErrorCode("STALE_REVISION")).toBe("STALE_REVISION");
});
