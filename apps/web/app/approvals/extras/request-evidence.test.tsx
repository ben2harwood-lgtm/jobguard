import * as React from "react";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RequestEvidence } from "./request-evidence";

// Persistent hook slots, as in extra-approvals.test.tsx: the rendered buttons are pressed through their handlers.
const hooks = vi.hoisted(() => ({
  cursor: 0, cells: [] as unknown[],
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) hooks.cells[index] = initial;
    return [hooks.cells[index], (value: unknown) => { hooks.cells[index] = typeof value === "function" ? value(hooks.cells[index]) : value; }];
  },
}));
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
beforeEach(() => { hooks.cursor = 0; hooks.cells = []; vi.stubGlobal("React", React); });
afterEach(() => vi.unstubAllGlobals());

type Node = React.ReactElement<{ children?: React.ReactNode; onClick?: () => void; "data-testid"?: string; disabled?: boolean }>;
function nodes(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement<Node["props"]>(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}
function text(tree: React.ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement<Node["props"]>(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const jobId = randomUUID(), extraId = randomUUID(), current = randomUUID(), older = randomUUID();
const hash = () => randomBytes(32).toString("hex");
const render = () => { hooks.cursor = 0; return RequestEvidence({ jobId, extraId, requestId: current }); };
const byId = (id: string) => nodes(render()).find(n => n.props["data-testid"] === id);
async function open(body: unknown, ok = true) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { calls.push(url); return { ok, status: ok ? 200 : 403, json: async () => body }; }));
  const button = nodes(render()).find(n => n.type === "button")!;
  expect(text(button)).toBe("Show the evidence for this request");
  button.props.onClick!(); await settle();
  return calls;
}

it("reads the evidence list only when asked, from the contractor route for this job and extra", async () => {
  const photo = hash(), basis = hash();
  const calls = await open({ extraId, requests: [
    { requestId: older, requestRevision: 1, evidence: { status: "recorded", items: [] }, rejection: { reasonCode: "insufficient_evidence", note: "Send the <b>photo</b>" } },
    { requestId: current, requestRevision: 2, evidence: { status: "recorded", items: [
      { ordinal: 1, role: "origin_photo", evidenceId: randomUUID(), sha256: photo },
      { ordinal: 2, role: "basis_evidence", evidenceId: randomUUID(), sha256: basis, invalidated: { reasonCode: "wrong_subject", invalidatedAt: "2026-12-01T10:00:00Z" } }] } }] });
  expect(calls).toEqual([`/api/contractor/jobs/${jobId}/site-extras/${extraId}/evidence`]);
  const items = byId("request-evidence-items")!;
  expect(text(items)).toContain(`Photo from site (fingerprint ${photo.slice(0, 12)})`);
  expect(text(items)).toContain(`Evidence for the price (fingerprint ${basis.slice(0, 12)})`);
  expect(text(byId("request-evidence-invalidated"))).toContain("No longer valid as evidence (it shows something else");
  // The earlier rejection is shown with its words and note; the note is text, never markup.
  expect(text(byId("request-evidence-rejections"))).toContain("Request 1: Not enough evidence. Note: Send the <b>photo</b>");
});

it.each([["object_revoked", "the file was withdrawn"], ["verification_invalid", "its check failed"], ["wrong_subject", "it shows something else"], ["some_future_code", "some_future_code"]])("names the invalidation reason %s in plain words", async (reasonCode, words) => {
  await open({ extraId, requests: [{ requestId: current, requestRevision: 1, evidence: { status: "recorded", items: [
    { ordinal: 1, role: "origin_photo", evidenceId: randomUUID(), sha256: hash(), invalidated: { reasonCode, invalidatedAt: "2026-12-01T10:00:00Z" } }] } }] });
  expect(text(byId("request-evidence-invalidated"))).toContain(`No longer valid as evidence (${words},`);
});

it("says plainly when the request opened before lists were kept, or with nothing attached", async () => {
  await open({ extraId, requests: [{ requestId: current, requestRevision: 1, evidence: { status: "not_recorded" } }] });
  expect(byId("request-evidence-not-recorded")).toBeDefined();
  hooks.cells = [];
  await open({ extraId, requests: [{ requestId: current, requestRevision: 1, evidence: { status: "recorded", items: [] } }] });
  expect(byId("request-evidence-empty")).toBeDefined();
  expect(byId("request-evidence-items")).toBeUndefined();
});

it("never shows another request's list as the displayed one", async () => {
  await open({ extraId, requests: [{ requestId: older, requestRevision: 1, evidence: { status: "recorded", items: [{ ordinal: 1, role: "origin_photo", evidenceId: randomUUID(), sha256: hash() }] } }] });
  expect(byId("request-evidence-missing")).toBeDefined();
  expect(byId("request-evidence-items")).toBeUndefined();
});

it("refuses an answer for a different extra and shows a refusal's code", async () => {
  await open({ extraId: randomUUID(), requests: [{ requestId: current, requestRevision: 1, evidence: { status: "not_recorded" } }] });
  expect(text(byId("request-evidence-error"))).toContain("different extra");
  expect(byId("request-evidence-not-recorded")).toBeUndefined();
  hooks.cells = [];
  await open({ code: "PERMISSION_DENIED" }, false);
  expect(text(byId("request-evidence-error"))).toBe("The evidence list could not be read (PERMISSION_DENIED).");
});
