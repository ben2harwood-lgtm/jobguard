import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProofStage, canCompleteStage, canSimulateInvalidation } from "./proof-stage";
vi.mock("./watchdog-panel", () => ({ useWatchdogActive: () => true }));
afterEach(() => vi.unstubAllGlobals());
it("names the work proof honestly as a practice certificate and preserves the journey controls and identities", () => {
  vi.stubGlobal("React", React);
  const html = renderToStaticMarkup(<ProofStage jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain('<h2 id="proof-title">Proof of the work</h2>');
  expect(html).toContain("Practice example: an electrical certificate");
  expect(html).not.toContain("Electrical stage proof");
  expect(html).toContain('id="work-proof"'); expect(html).toContain('aria-labelledby="proof-title"');
  for (const id of ["proof-state", "stage-status", "mandatory-decision-count", "real-external-actions"]) expect(html).toContain(`data-testid="${id}"`);
  for (const label of ["Attach generated practice image", "Check file integrity", "Complete this stage"]) expect(html).toContain(label);
});
it("hides proof invalidation when the view says it is unavailable (practice V2) and keeps it otherwise", () => {
  expect(canSimulateInvalidation({ canInvalidate: false })).toBe(false);
  expect(canSimulateInvalidation({})).toBe(true);
  expect(canSimulateInvalidation({ canInvalidate: true })).toBe(true);
});
it("offers Complete for an eligible file, and again for rework once the replacement is the proof the stage needs", () => {
  const file = (fields: Record<string, unknown>) => ({ id: "u", state: "verified", objectVersionId: "o", evidenceId: "e", ...fields });
  expect(canCompleteStage({ upload: file({ replaceable: false }), completion: null })).toBe(true);
  expect(canCompleteStage({ upload: file({ replaceable: true }), completion: null })).toBe(false);
  expect(canCompleteStage({ upload: file({ state: "pending", replaceable: false }), completion: null })).toBe(false);
  // Completed and current: nothing to complete.
  expect(canCompleteStage({ upload: file({ replaceable: false }), completion: { id: "c", reviewRequired: false } })).toBe(false);
  // Invalidated: the old completion needs review and the invalidated file is replaceable, so Complete waits.
  expect(canCompleteStage({ upload: file({ replaceable: true }), completion: { id: "c", reviewRequired: true } })).toBe(false);
  // A checked replacement the server calls eligible supersedes the old completion.
  expect(canCompleteStage({ upload: file({ replaceable: false }), completion: { id: "c", reviewRequired: true } })).toBe(true);
  // A view that doesn't say (main's) never offers rework completion on the invalidated file itself.
  expect(canCompleteStage({ upload: file({}), completion: { id: "c", reviewRequired: true } })).toBe(false);
  expect(canCompleteStage(null)).toBe(false);
});
