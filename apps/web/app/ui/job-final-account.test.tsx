import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { CustomerInvoices } from "./customer-invoices";
import { FinalAccountLock } from "./final-account-lock";
import { JobFinalAccount } from "./job-final-account";

// Use the real source contract before workspace dist artifacts have been built.
vi.mock("@jobguard/api/final-account-contracts", () => import("../../../api/src/final-account.contracts.js"));
vi.mock("./final-account-lock", () => ({ FinalAccountLock: () => null }));
vi.mock("./customer-invoices", () => ({ CustomerInvoices: () => null }));

// Reuse the job-parties test's hook runtime to press real handlers before a rerender.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    reset() { cursor = 0; slots.length = 0; effects.length = 0; },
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
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });


const jobId = "11111111-1111-4111-8111-111111111111";
const view = { version: 1, environment: "synthetic_demo", jobId, account: null };
const lockView = { version: "final-account-lock.view.v1", jobId, account: null, captures: [], lock: null, dispositions: [], termsAccepted: false, checkStatus: null, invoiceGuard: "FINAL_ACCOUNT_LOCK_REQUIRED" };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
type Node = React.ReactElement<Record<string, unknown>>;
function findButton(node: React.ReactNode): Node | undefined {
  if (Array.isArray(node)) return node.map(findButton).find(Boolean);
  if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
  return node.type === "button" && node.props.children === "Build final account"
    ? node : findButton(node.props.children as React.ReactNode);
}
function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join(" ");
  if (React.isValidElement<Record<string, unknown>>(node)) return text(node.props.children as React.ReactNode);
  return typeof node === "string" ? node : "";
}
async function setup() {
  vi.stubGlobal("React", React);
  // On a V2 page the read is V2's close-out read: main's lock view, which carries the final account.
  const read = closeOut.v2 ? { ...lockView, account: null } : view;
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => read });
  vi.stubGlobal("fetch", fetch);
  const render = () => { hooks.render(); const tree = JobFinalAccount({ jobId }); hooks.effects(); return tree; };
  render();
  await tick();
  return { fetch, render, button: findButton(render())! };
}

it("ignores same-turn repeat clicks and clears busy after a successful response", async () => {
  const { fetch, render, button } = await setup();
  let resolve!: (response: unknown) => void;
  fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const click = button.props.onClick as () => void;
  click(); click();
  expect(fetch).toHaveBeenCalledTimes(2); // initial GET, one POST
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ expectedRevision: 0 });
  expect(findButton(render())!.props).toMatchObject({ disabled: true, "aria-busy": true });
  resolve({ ok: true, json: async () => view });
  await tick();
  expect(findButton(render())!.props).toMatchObject({ disabled: false, "aria-busy": false });
  expect(text(render())).toContain("Final account rebuilt from accepted history and approved changes.");
});

it.each([
  ["STALE_FINAL_ACCOUNT_REVISION", "A final account build is already in progress or has completed."],
  ["STALE_APPROVED_SOURCES", "The approved sources changed."],
])("distinguishes %s and releases the guard", async (code, notice) => {
  const { fetch, render, button } = await setup();
  fetch.mockResolvedValueOnce({ status: 409, ok: false, json: async () => ({ code }) });
  (button.props.onClick as () => void)();
  await tick();
  const tree = render();
  expect(text(tree)).toContain(notice);
  if (code === "STALE_FINAL_ACCOUNT_REVISION") expect(text(tree)).not.toContain("The approved sources changed.");
  expect(findButton(tree)!.props).toMatchObject({ disabled: false, "aria-busy": false });
  (findButton(tree)!.props.onClick as () => void)();
  await tick();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(text(render())).toContain("Final account rebuilt");
});

it.each(["network", "http", "invalid-json"])("releases the guard after %s failure", async failure => {
  const { fetch, render, button } = await setup();
  if (failure === "network") fetch.mockRejectedValueOnce(new Error("offline"));
  else if (failure === "http") fetch.mockResolvedValueOnce({ ok: false, status: 500 });
  else fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ invalid: true }) });
  (button.props.onClick as () => void)();
  await tick();
  const tree = render();
  expect(text(tree)).toContain("The final account could not be built.");
  expect(findButton(tree)!.props).toMatchObject({ disabled: false, "aria-busy": false });
  (findButton(tree)!.props.onClick as () => void)();
  await tick();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("does not assemble on a variation save; explicit rebuilding passes the saved descendant to invoice controls",async()=>{
 const {fetch,render,button}=await setup();
 const account={id:"11111111-1111-4111-8111-111111111112",revision:2,sourceHash:"a".repeat(64),taxPolicyVersion:"reference",totals:{net:{pence:18000,currency:"GBP"},tax:{pence:3600,currency:"GBP"},total:{pence:21600,currency:"GBP"}},issueBlocked:false,findings:[],lines:[],proof:[],pending:[]};
 vi.stubGlobal("window",new EventTarget());window.dispatchEvent(new CustomEvent("job-saved",{detail:{jobId}}));await tick();expect(fetch).toHaveBeenCalledTimes(1);
 fetch.mockResolvedValueOnce({ok:true,json:async()=>({...view,account})});(button.props.onClick as ()=>void)();await tick();
 function all(node:React.ReactNode):Node[]{if(Array.isArray(node))return node.flatMap(all);if(!React.isValidElement<Record<string,unknown>>(node))return [];return [node,...all(node.props.children as React.ReactNode)];}
 const invoice=all(render()).find(node=>node.type===CustomerInvoices)!;
 expect(invoice.props).toMatchObject({jobId,finalAccount:{id:account.id,sourceHash:account.sourceHash}});
});

it("passes the explicit build action to final-account completion", async () => {
 const { fetch, render, button } = await setup();
 const account = { id: "11111111-1111-4111-8111-111111111112", revision: 1, sourceHash: "a".repeat(64), taxPolicyVersion: "reference",
  totals: { net: { pence: 18000, currency: "GBP" }, tax: { pence: 36000, currency: "GBP" }, total: { pence: 54000, currency: "GBP" } },
  issueBlocked: false, findings: [], lines: [], proof: [], pending: [] };
 fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...view, account }) });
 (button.props.onClick as () => void)();
 await tick();
 function findLock(node: React.ReactNode): Node | undefined {
  if (Array.isArray(node)) return node.map(findLock).find(Boolean);
  if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
  return node.type === FinalAccountLock ? node : findLock(node.props.children as React.ReactNode);
 }
 const lock = findLock(render());
 expect(lock?.props.onRebuild).toEqual(expect.any(Function));
 (lock!.props.onRebuild as () => Promise<void>)();
 await tick();
 expect(fetch.mock.calls.at(-1)?.[1]).toMatchObject({ method: "POST", body: expect.stringContaining('"expectedRevision":1') });
});

it("Q153: on a V2 job page the build posts to V2's close-out route, never to main's final-account route", async () => {
  closeOut.v2 = true;
  try {
    const { fetch, button } = await setup();
    fetch.mockResolvedValueOnce({ ok: true, json: async () => view });
    (button.props.onClick as () => void)();
    await tick();
    expect(fetch.mock.calls[0]![0]).toBe(`/api/jobs/${jobId}/close-out/account`); // main's read refuses V2 once an account exists
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain(`/api/jobs/${jobId}/final-account`);
    const posts = fetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts.map(([path]) => path)).toEqual([`/api/jobs/${jobId}/close-out/account`]);
    expect(JSON.parse(posts[0]![1].body)).toMatchObject({ version: "final-account.assemble.v1", expectedRevision: 0 });
  } finally { closeOut.v2 = false; }
});

it("Q153: a V2 owner-only refusal is named in plain words", async () => {
  closeOut.v2 = true;
  try {
    const { fetch, render, button } = await setup();
    fetch.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ code: "WORK_PLAN_EDITOR_REQUIRED" }) });
    (button.props.onClick as () => void)();
    await tick();
    expect(text(render())).toContain("Only the firm's owner can build, review or complete the final account.");
  } finally { closeOut.v2 = false; }
});

// Invite-to-paid walk, 23 Dec: a real firm saw "Membership d150… Server time 2026-…" under Builder's statement.
it("shows the builder's statement in plain words, with the membership and server time behind Technical details", async () => {
  vi.stubGlobal("React", React);
  const account = { id: "11111111-1111-4111-8111-111111111112", revision: 1, sourceHash: "a".repeat(64), taxPolicyVersion: "reference",
    totals: { net: { pence: 100, currency: "GBP" }, tax: { pence: 20, currency: "GBP" }, total: { pence: 120, currency: "GBP" } },
    issueBlocked: false, findings: [], lines: [], proof: [], pending: [],
    proofStatement: { id: "11111111-1111-4111-8111-111111111113", includesElectricalWork: false, membershipId: "d1500000-0000-4000-8000-000000000003", recordedAt: "2026-12-23T13:01:30.699Z" } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...view, account }) }));
  const render = () => { hooks.render(); const tree = JobFinalAccount({ jobId }); hooks.effects(); return tree; };
  render(); for (let i = 0; i < 5; i++) { await tick(); render(); }
  const { renderToStaticMarkup } = await import("react-dom/server");
  const html = renderToStaticMarkup(render() as React.ReactElement);
  const statement = html.slice(html.indexOf("Builder’s statement"), html.indexOf("Proof sources"));
  expect(statement).toMatch(/Does this job include electrical work\? No<br\/>Recorded 23 Dec 2026, \d\d:01<\/p>/u);
  const shown = statement.slice(0, statement.indexOf("<details>"));
  expect(shown).not.toContain("Membership"); expect(shown).not.toContain("Server time"); expect(shown).not.toContain("d1500000");
  expect(statement.slice(statement.indexOf("<summary>Technical details</summary>"))).toContain("Server time 2026-12-23T13:01:30.699Z");
});
