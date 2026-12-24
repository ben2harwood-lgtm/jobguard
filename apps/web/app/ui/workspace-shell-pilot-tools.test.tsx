import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceShell } from "./workspace-shell";
import type { CaptureWorkspaceResponse } from "@jobguard/api/capture-contracts";

const state = vi.hoisted(() => ({ values: [] as unknown[], effects: [] as (() => unknown)[], setters: [] as ReturnType<typeof vi.fn>[], live: false, editor: null as React.ReactNode }));
vi.mock("react", async original => ({
 ...await original<typeof React>(), useContext: () => 0,
 useState: (initial: unknown) => { const setter=vi.fn();state.setters.push(setter);return [state.values.length ? state.values.shift() : typeof initial === "function" ? initial() : initial,setter]; },
 useRef: (current: unknown) => ({ current }),
 useCallback: (fn: unknown) => fn,
 useEffect: (effect: () => unknown) => { state.effects.push(effect); },
}));
// Model the persisted reads that QuoteEditor and JobFinalAccount load in the browser.
vi.mock("./quote-editor", async original => {
 const { QuoteEditor } = await original<typeof import("./quote-editor")>();
 return { QuoteEditor: (props: React.ComponentProps<typeof QuoteEditor>) => {
  if (state.live) state.values = [true, null, false, false, true, jobId, 1, "", [], [], [], "practice@example.invalid", null, "simulated_delivery", false,
   { documentVersion: 1, netPence: 100000, totalPence: 120000, acceptedAt: "2026-11-09", actor: "Builder", method: "email", sourceEvidence: "Fictional" },
   null, "Fictional customer", "email", "2026-11-09", [], { acceptedNetPence: 100000, acceptedDocumentVersion: 1, baseCreditPence: 0 }, false, null, "no_charge"];
  state.editor = QuoteEditor(props);
  return state.editor;
 } };
});
vi.mock("./job-final-account", async original => {
 const { JobFinalAccount } = await original<typeof import("./job-final-account")>();
 return { JobFinalAccount: (props: React.ComponentProps<typeof JobFinalAccount>) => {
  if (state.live) state.values = [{ account: { id: jobId, revision: 1, sourceHash: "a".repeat(64), lines: [], pending: [], proof: [], issueBlocked: false, totals: { net: { pence: 100000 }, tax: { pence: 20000 }, total: { pence: 120000 } } } }, false, false, "", false];
  return JobFinalAccount(props);
 } };
});
afterEach(() => vi.unstubAllGlobals());
const jobId = "11111111-1111-4111-8111-111111111112";
function workspace(status: CaptureWorkspaceResponse["status"], fragment = "", initialPricing = false, savedJobId = jobId, practiceTools = true) {
 vi.stubGlobal("React", React);
 const capture: CaptureWorkspaceResponse = {
  version: 1, environment: "synthetic_demo", captureId: savedJobId, jobId: savedJobId, proposalId: savedJobId, reviewId: savedJobId,
  status, source: { text: "Fictional room", version: 1, kind: "text", acquisition: null, audioByteLength: 0 },
  proposal: { title: "Fictional decorating job", lines: [], questions: [] }, review: null,
 };
 state.live = ["live", "invoiced", "paid"].includes(status);
 state.effects = [];state.setters=[];
 state.values = [null, capture, null, false, fragment];
 return WorkspaceShell({ jobId: savedJobId, initialPricing, practiceTools });
}

// The V2 pilot: the demo-only practice tools (purchase order, supplier documents, practice receipts and the rest) are not
// part of a pilot firm's job, so none of them is mounted, folded or not.
it.each(["draft", "quoting", "live"] as const)("mounts no practice tools in the %s pilot job, and keeps them everywhere else", status => {
 const off = renderToStaticMarkup(workspace(status, "", false, jobId, false));
 for (const gone of ["Practice tools — demo only", 'id="purchase-orders"', 'id="practice-tools"', "First job trial and card", "Recovery practice guide", "Practice journey progress"])
  expect(off).not.toContain(gone);
 expect(off).toContain("Fictional decorating job");
 const on = renderToStaticMarkup(workspace(status));
 expect(on).toContain("Practice tools — demo only");
 expect(on).toContain('id="purchase-orders"');
 expect(on).toContain("Practice journey progress");
});

// Review note (24 Dec): Final Check is told it's a pilot job, so it never mounts the fictional old-evidence import.
it("tells Final Check whether practice tools are on", async () => {
 const { FinalCheckReveal } = await import("./final-check-reveal");
 const find = (node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] => Array.isArray(node) ? node.flatMap(find)
  : React.isValidElement<Record<string, unknown>>(node) ? [node, ...Object.values(node.props).flatMap(value => find(value as React.ReactNode))] : [];
 const practice = (tools: boolean) => find(workspace("live", "", false, jobId, tools)).filter(n => n.type === FinalCheckReveal).map(n => n.props.practice);
 expect(practice(false)).toEqual([false]);
 expect(practice(true)).toEqual([true]);
});
