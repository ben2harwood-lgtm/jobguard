// EP-E-a phone half: a capture taken with a not-yet-synced site note waits for the note's extra, binds its scope
// item once (from the server's by-command read), and never begins an upload with a guessed scope item.
import { expect, it, vi } from "vitest";
import { NativeCaptureUpload } from "./capture-upload";
import { localData, MobileClientError } from "./lifecycle-contracts";
import { WorkspaceDocument } from "./workspace-document";

vi.mock("react-native", () => ({ View: "View", Text: "Text", TextInput: "TextInput", Button: "Button" }));
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = async (data: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
 byte => byte.toString(16).padStart(2, "0")).join("");
const uploadId = id(5), jobId = id(6), scopeItemId = id(7), finalizeCommandId = id(8), noteCommandId = id(9), extraId = id(10);
const capture = (overrides: Record<string, unknown> = {}) => ({ version: "native-capture-upload.v1", environment: "synthetic_demo",
 attachment: { id: uploadId, base64: "AQID" }, jobId, scopeItemId: null, capturedAtMs: 1, expiresAtMs: 3, contentType: "image/png",
 finalizeCommandId, ...overrides });
const resolved = (overrides: Record<string, unknown> = {}) => ({ version: "site-extra-resolved.v1", environment: "synthetic_demo",
 realExternalActions: 0, jobId, commandId: noteCommandId, extraId, scopeItemId, ...overrides });

function harness() {
 const partition = { userId: id(1), tenantId: id(2), membershipId: id(3), mobileSessionId: id(4), deviceInstanceId: "fictional" };
 let saved = JSON.stringify({ version: "mobile-cache.v1", metadata: { version: "mobile-local-metadata.v1", partition, localSchemaVersion: 1 },
  notes: [], files: [], unsyncedWork: "none" });
 const store = { encryption: "sqlcipher" as const, read: async () => saved, write: async (value: string) => { saved = value; }, close: async () => {} };
 const requests: Array<Record<string, unknown>> = [];
 const transport = { transfer: vi.fn(async (raw: unknown) => {
  const request = raw as Record<string, unknown>;
  requests.push(request);
  const { version: _version, action, ...fields } = request;
  if (action === "begin") return fields;
  if (action === "status") return { status: { version: "resumable-evidence.v1", state: "pending", nextOffset: 0 }, checkedAtMs: 2 };
  if (action === "append") return { nextOffset: 3 };
  return { evidenceId: uploadId, jobId, scopeItemId, objectVersionId: "fictional-version", byteLength: 3, sha256: await digest(Uint8Array.of(1, 2, 3)) };
 }) };
 // A fresh document per call, as after a restart.
 const driver = () => new NativeCaptureUpload(new WorkspaceDocument(store, partition), { assertCurrent: async () => {} }, transport, digest);
 const row = () => localData.parse(JSON.parse(saved)).captures.find(c => c.item.uploadId === uploadId)!;
 return { driver, row, requests, transport };
}
const denied = expect.objectContaining({ code: "MOBILE_DENIED" });

it("refuses to upload a note-bound capture before its scope item is bound, and stays local_only so it can still be bound", async () => {
 const { driver, row, transport } = harness();
 await driver().keep(capture(), { noteCommandId });
 expect(row().upload).toMatchObject({ noteCommandId });
 await expect(driver().transfer(uploadId)).rejects.toEqual(denied);
 expect(transport.transfer).not.toHaveBeenCalled();
 expect(row().item).toMatchObject({ status: "local_only", scopeItemId: null });
 await driver().bindScope(uploadId, scopeItemId);
 await driver().transfer(uploadId);
 expect(row().item).toMatchObject({ status: "verified", scopeItemId });
});

it("resolves the scope item from the server's by-command read, sending the capture's job and note command", async () => {
 const { driver, row, requests } = harness();
 await driver().keep(capture(), { noteCommandId });
 const lookup = { resolve: vi.fn(async () => resolved()) };
 await expect(driver().resolveScope(uploadId, lookup)).resolves.toBe(true);
 expect(lookup.resolve).toHaveBeenCalledWith(jobId, noteCommandId);
 expect(row().item.scopeItemId).toBe(scopeItemId);
 await driver().transfer(uploadId);
 expect(requests.find(r => r.action === "begin")).toMatchObject({ scopeItemId });
 // Already bound: no second lookup is needed.
 await expect(driver().resolveScope(uploadId, lookup)).resolves.toBe(true);
 expect(lookup.resolve).toHaveBeenCalledTimes(1);
});

it.each([
 ["a thrown lookup (offline or NOT_FOUND)", async () => { throw new Error("fictional offline"); }],
 ["an unexpected reply", async () => ({ extraId })],
 ["another job's extra", async () => resolved({ jobId: id(11) })],
 ["another note's extra", async () => resolved({ commandId: id(12) })],
])("leaves the capture unbound on %s", async (_label, resolve) => {
 const { driver, row } = harness();
 await driver().keep(capture(), { noteCommandId });
 await expect(driver().resolveScope(uploadId, { resolve })).resolves.toBe(false);
 expect(row().item.scopeItemId).toBeNull();
});

it("binds only once, only while local_only, and only a capture kept with a note", async () => {
 const plain = harness();
 await plain.driver().keep(capture());
 await expect(plain.driver().bindScope(uploadId, scopeItemId)).rejects.toEqual(denied);
 await expect(plain.driver().resolveScope(uploadId, { resolve: async () => resolved() })).rejects.toEqual(denied);

 const { driver, row } = harness();
 await driver().keep(capture(), { noteCommandId });
 await driver().bindScope(uploadId, scopeItemId);
 await expect(driver().bindScope(uploadId, id(13))).rejects.toEqual(denied);
 await expect(driver().bindScope(uploadId, scopeItemId)).rejects.toEqual(denied);
 expect(row().item.scopeItemId).toBe(scopeItemId);
 await expect(driver().bindScope(id(14), scopeItemId)).rejects.toEqual(denied);
});

it("keeps the note link honest: a scope item with a note, a reused id, or a changed replay is refused", async () => {
 const { driver, row } = harness();
 await expect(driver().keep(capture({ scopeItemId }), { noteCommandId })).rejects.toEqual(denied);
 await expect(driver().keep(capture(), { noteCommandId: finalizeCommandId })).rejects.toEqual(denied);
 await expect(driver().keep(capture(), { noteCommandId: uploadId })).rejects.toEqual(denied);
 await driver().keep(capture(), { noteCommandId });
 await driver().bindScope(uploadId, scopeItemId);
 // Replaying the same keep after binding is accepted and changes nothing.
 await driver().keep(capture(), { noteCommandId });
 expect(row().item.scopeItemId).toBe(scopeItemId);
 await expect(driver().keep(capture(), { noteCommandId: id(15) })).rejects.toEqual(denied);
 await expect(driver().keep(capture())).rejects.toEqual(denied);
});

it("rejects a stored note-bound capture that left local_only without a scope item", () => {
 const item = { version: "offline-capture-item.v1", environment: "synthetic_demo", uploadId, jobId, scopeItemId: null, kind: "photo",
  contentType: "image/png", clientSha256: "a".repeat(64), clientMetadata: { deviceCapturedAtMs: 1 }, byteLength: 3,
  status: "uploading", serverVerification: null };
 const partition = { userId: id(1), tenantId: id(2), membershipId: id(3), mobileSessionId: id(4), deviceInstanceId: "fictional" };
 const base = { version: "mobile-cache.v1", metadata: { version: "mobile-local-metadata.v1", partition, localSchemaVersion: 1 },
  notes: [], files: [{ id: uploadId, base64: "AQID" }], unsyncedWork: "present" };
 const upload = { finalizeCommandId, requestedExpiresAtMs: 3, serverExpiresAtMs: null, nextOffset: 0 };
 expect(localData.safeParse({ ...base, captures: [{ item, upload: { ...upload, noteCommandId } }] }).success).toBe(false);
 expect(localData.safeParse({ ...base, captures: [{ item, upload }] }).success).toBe(true);
 expect(MobileClientError).toBeDefined();
});
