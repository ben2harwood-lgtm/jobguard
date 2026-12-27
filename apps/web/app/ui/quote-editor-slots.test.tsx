import * as React from "react";
import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { QuoteEditor } from "./quote-editor";
import { ReviewProposal, type ReviewCaptureResult } from "./review-proposal";
import { JobFinalAccount } from "./job-final-account";

const hooks = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("react", async original => ({
 ...await original<typeof React>(),
 useState: (initial: unknown) => [hooks.values.length ? hooks.values.shift() : typeof initial === "function" ? initial() : initial, vi.fn()],
 useRef: (current: unknown) => ({ current }),
 useCallback: (fn: unknown) => fn,
 useMemo: (fn: () => unknown) => fn(),
 useEffect: () => undefined,
 // Components are called as plain functions here, so a context read gets its default value (CW-22 practice flag).
 useContext: (context: React.Context<unknown>) => (context as unknown as { _currentValue: unknown })._currentValue,
}));
afterEach(() => { hooks.values = []; vi.unstubAllGlobals(); });
const jobId = "11111111-1111-4111-8111-111111111112";
const result: ReviewCaptureResult = {
 version: 1, environment: "synthetic_demo", captureId: jobId, jobId, proposalId: jobId, reviewId: jobId,
 status: "quoting", source: { text: "Fictional room", version: 1, kind: "text", acquisition: null, audioByteLength: 0 },
 proposal: { title: "Fictional decorating job", lines: [], questions: [] }, review: null,
};
// Hashes of the full static markup captured from HEAD before adding optional slots.
// Unlike a partial heading assertion, this detects any change to the no-slot DOM.
it.each([
 ["QuoteEditor", () => <QuoteEditor jobId={jobId} source={[]} questions={[]} back={() => undefined}/>, "0a0042b305b7d0c91785d8b7c32f6a089afd9cc89d02117f55a0991648d726a5"],
 ["ReviewProposal", () => <ReviewProposal result={result} initialPricing back={() => undefined}/>, "0a0042b305b7d0c91785d8b7c32f6a089afd9cc89d02117f55a0991648d726a5"],
 ["JobFinalAccount", () => { hooks.values = [{ account: null }, false]; return <JobFinalAccount jobId={jobId}/>; }, "eaf4e1fb69fe34495f39e7e6df3fda6a248b32268c2ddb47d43d075d1d737a0c"],
] as const)("keeps %s markup identical when no slot is passed", (_name, component, expected) => {
 vi.stubGlobal("React", React);
 const html = renderToStaticMarkup(component());
 const hash = createHash("sha256").update(html).digest("hex");
 expect(hash).toBe(expected);
});

function findButton(node: React.ReactNode, label: string): React.ReactElement<{onClick:(event:{detail:number})=>void}> | undefined {
 if (Array.isArray(node)) return node.map(child => findButton(child, label)).find(Boolean);
 if (!React.isValidElement<{children?:React.ReactNode}>(node)) return;
 if (node.type === "button" && node.props.children === label) return node as ReturnType<typeof findButton>;
 return findButton(node.props.children, label);
}
it("ignores the second pointer activation landing on Scope review after opening pricing", () => {
 vi.stubGlobal("React", React);
 const back = vi.fn();
 const tree = QuoteEditor({jobId, source:[], questions:[], back});
 const button = findButton(tree, "← Scope review")!;
 expect(button).toBeTruthy();
 button.props.onClick({detail:2});
 expect(back).not.toHaveBeenCalled();
 // An intentional fresh pointer click or keyboard activation still navigates.
 button.props.onClick({detail:1});
 button.props.onClick({detail:0});
 expect(back).toHaveBeenCalledTimes(2);
});

it("keeps loaded live markup identical when no slot is passed", () => {
 vi.stubGlobal("React", React);
 hooks.values = [true, null, false, false, true, jobId, 1, "", [], [], [], "practice@example.invalid", null, "simulated_delivery", false,
  {documentVersion:1, netPence:100000, totalPence:120000, acceptedAt:"2026-11-09", actor:"Builder", method:"email", sourceEvidence:"Fictional"},
  null, "Fictional customer", "email", "2026-11-09", [], {acceptedNetPence:100000, acceptedDocumentVersion:1, baseCreditPence:0}, false, null, "no_charge"];
 const html = renderToStaticMarkup(<QuoteEditor jobId={jobId} source={[]} questions={[]} back={()=>undefined}/>);
 // Verified against origin/main cf67be77 with this same fixture (including proof statement).
 // Main intentionally groups the practice delivery controls in a labelled fieldset.
 expect(html).toContain("<legend>Practice only: pretend sending problems</legend>");
 expect(createHash("sha256").update(html).digest("hex")).toBe("aa5e6a208a514a23b82619df2ea084f1e0b734b366e95b76659caf85592980f4");
});
