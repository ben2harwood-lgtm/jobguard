import { afterEach, expect, it, vi } from "vitest";
import { capture, deliver, phoneKey, seal, unseal } from "./phone-store";

const jobId = crypto.randomUUID(), commandId = crypto.randomUUID();
const extra = { version: "variation-command.v1", action: "propose", proposalId: commandId,
  scopeItemId: crypto.randomUUID(), existingScopeItemId: null, lineageParentScopeItemId: null,
  description: "Add a rail", captureText: "Add a rail", price: null };
afterEach(() => vi.unstubAllGlobals());

it("allows only an unpriced new draft, diary text or photo", () => {
  expect(capture.parse(extra)).toEqual(extra);
  expect(capture.safeParse({ ...extra, price: { unitRatePence: 100, quantity: "1", unit: "item", direction: "addition" } }).success).toBe(false);
  expect(capture.safeParse({ ...extra, action: "approve" }).success).toBe(false);
  expect(capture.safeParse({ ...extra, url: "/api/jobs/other/variations" }).success).toBe(false);
  for (const entryMode of ["typed","dictated_text"]) {
    expect(capture.safeParse({ version: "job-diary-input.v1", commandId, text: "Paint dry", onSite: true, entryMode }).success).toBe(true);
  }
});

it("a reload can open an edit but another job, session or firm cannot", async () => {
  const { key } = await phoneKey("session","firm");
  const bytes = new TextEncoder().encode("Fictional job note");
  const encrypted = await seal(key, jobId, bytes);
  expect(new Uint8Array(await unseal((await phoneKey("session","firm")).key, jobId, encrypted))).toEqual(bytes);
  for (const [session, firm, name] of [["new","firm",jobId],["session","other",jobId],["session","firm","other"]] as const)
    await expect(unseal((await phoneKey(session, firm)).key, name, encrypted)).rejects.toThrow();
});

it("reuses the exact id after a lost answer and refuses an unrelated result", async () => {
  const send = vi.fn().mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(Response.json({
    version: 1, environment: "synthetic_demo", jobId, parentScopeItemId: crypto.randomUUID(), baselinePence: 0,
    capPence: 0, approvedAdditionsPence: 0, approvedOmissionsPence: 0, pendingExtrasPence: 0, variations: [],
  }));
  vi.stubGlobal("fetch", send);
  const retry = () => deliver("bound", jobId, capture.parse(extra));
  await expect(retry()).rejects.toThrow("offline");
  expect(await retry()).toBe(false);
  expect(send.mock.calls[0]![1].body).toBe(send.mock.calls[1]![1].body);
  expect(send.mock.calls[1]![1].headers["x-jobguard-page-session"]).toBe("bound");
});

it("only the exact photo receipt allows removal", async () => {
  const bytes = new Uint8Array([1,2,3]).buffer;
  const command = capture.parse({ version: "site-photo.v1", commandId, capturedAt: new Date().toISOString(), contentType: "image/png" });
  const receipt = { version: "site-photo-saved.v1", commandId, jobId, sha256: Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex") };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ ...receipt, sha256: "wrong" }))
    .mockResolvedValueOnce(Response.json(receipt)));
  expect(await deliver("bound",jobId,command,bytes)).toBe(false);
  expect(await deliver("bound",jobId,command,bytes)).toBe(true);
});
