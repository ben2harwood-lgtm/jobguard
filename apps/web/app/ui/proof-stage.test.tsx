import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { commandKey, newestOnly, ProofStage, proofUploadControls } from "./proof-stage";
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

it("H1: a refused or timed-out upload lets the builder attach a new image; an interrupted check can run again", () => {
  const upload = (state: string, replaceable?: boolean) => ({ id: "u", state, objectVersionId: "v", evidenceId: null, ...(replaceable === undefined ? {} : { replaceable }) });
  expect(proofUploadControls(null)).toEqual({ canAttach: true, canCheck: false, state: "Not attached" });
  expect(proofUploadControls(upload("pending"))).toMatchObject({ canAttach: false, canCheck: true, state: "Uploading" });
  // An interrupted verification leaves the upload quarantined: the check can be run again while it is in time.
  expect(proofUploadControls(upload("quarantined", false))).toMatchObject({ canAttach: false, canCheck: true });
  expect(proofUploadControls(upload("pending", true))).toEqual({ canAttach: true, canCheck: false, state: "This upload ran out of time. Attach a new image." });
  expect(proofUploadControls(upload("quarantined", true))).toMatchObject({ canAttach: true, canCheck: false });
  expect(proofUploadControls(upload("rejected", true))).toEqual({ canAttach: true, canCheck: false, state: "This file was refused. Attach a new image." });
  // Main's read sends no flag: its controls stay as they were.
  expect(proofUploadControls(upload("rejected"))).toMatchObject({ canAttach: false, canCheck: false });
  expect(proofUploadControls(upload("verified"))).toMatchObject({ canAttach: false, canCheck: false, state: "File integrity checked · synthetic example" });
});

// #1383 desktop Codex P2: a lost answer keeps the command id for that press, so pressing again replays it.
it("keys a command by its action and target, so a retry of the same press reuses its id", () => {
  const attach = { action: "select_generated", scopeItemId: "s", fixture: "completion-photo" };
  expect(commandKey(attach)).toBe(commandKey({ ...attach }));
  expect(commandKey(attach)).not.toBe(commandKey({ action: "finalize", uploadId: "u", objectVersionId: "v" }));
  expect(commandKey({ action: "finalize", uploadId: "u1" })).not.toBe(commandKey({ action: "finalize", uploadId: "u2" }));
});

// #1383 desktop Codex round 2 P2: an Attach that replaces an upload gets its own command, so a lost response that a read
// later confirmed never replays the expired upload's receipt; a retry with nothing attached still reuses its command.
it("keys a replacement Attach by the upload it replaces", () => {
  const attach = { action: "select_generated", scopeItemId: "s", fixture: "completion-photo" };
  expect(commandKey(attach, null)).toBe(commandKey(attach, undefined));
  expect(commandKey(attach, "expired-upload")).not.toBe(commandKey(attach, null));
  expect(commandKey({ action: "finalize", uploadId: "u" }, "x")).toBe(commandKey({ action: "finalize", uploadId: "u" }, "y"));
});

// #1383 desktop Codex round 2 P2: a slow recovery read that started before a successful retry is discarded.
it("lets only the newest read or answer set the panel", () => {
  const reads = newestOnly();
  const slowRecovery = reads.start();
  const retryAnswer = reads.start();
  expect(reads.isLatest(slowRecovery)).toBe(false);
  expect(reads.isLatest(retryAnswer)).toBe(true);
});
