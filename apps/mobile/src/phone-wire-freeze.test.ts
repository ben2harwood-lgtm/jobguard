// EP-A4b: the phone's evidence upload wire and its local routes are FROZEN at v1 (docs/contracts/phone-command-freeze-v1.md).
// A failure here means a frozen request, reply, chunk size or route changed. Do not edit the fixture to pass:
// add a v2 beside it and record the change in the freeze contract.
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { NativeCaptureUpload, nativeCaptureWireV1 } from "./capture-upload";
import { localApi, localSmallBuilderQueue } from "./local-api";
import { WorkspaceDocument } from "./workspace-document";

vi.mock("react-native", () => ({ View: "View", Text: "Text", TextInput: "TextInput", Button: "Button" }));
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = async (data: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
 byte => byte.toString(16).padStart(2, "0")).join("");

/** The live wire: each schema as JSON Schema (input side), the chunk size, and the requests one full upload and each local route send. */
async function phoneWire() {
 const { chunkBytes, ...schemas } = nativeCaptureWireV1;
 const wire = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, JSON.parse(JSON.stringify(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })))]));
 // One full upload: begin, status at offset 0, append all three bytes, finalize.
 const partition = { userId: id(1), tenantId: id(2), membershipId: id(3), mobileSessionId: id(4), deviceInstanceId: "fictional" };
 let saved = JSON.stringify({ version: "mobile-cache.v1", metadata: { version: "mobile-local-metadata.v1", partition, localSchemaVersion: 1 }, notes: [], files: [], unsyncedWork: "none" });
 const store = { encryption: "sqlcipher" as const, read: async () => saved, write: async (value: string) => { saved = value; }, close: async () => {} };
 const uploadId = id(5), jobId = id(6), scopeItemId = id(7), captureRequests: unknown[] = [];
 const transport = { transfer: async (raw: unknown) => {
  const request = raw as { action: string; bytes?: Uint8Array };
  // The begin digest is checked here and recorded by name, so the fixture holds no long hex value (gitleaks reads one as a key).
  const recorded: Record<string, unknown> = request.bytes ? { ...request, bytes: Array.from(request.bytes) } : { ...request };
  if ("clientSha256" in recorded) { expect(recorded.clientSha256).toBe(await digest(Uint8Array.of(1, 2, 3))); recorded.clientSha256 = "sha256(bytes)"; }
  captureRequests.push(recorded);
  if (request.action === "begin") { const { version: _v, action: _a, ...fields } = request as Record<string, unknown>; return fields; }
  if (request.action === "status") return { status: { version: "resumable-evidence.v1", state: "pending", nextOffset: 0 }, checkedAtMs: 2 };
  if (request.action === "append") return { nextOffset: 3 };
  return { evidenceId: uploadId, jobId, scopeItemId, objectVersionId: "fictional-server-version", byteLength: 3, sha256: await digest(Uint8Array.of(1, 2, 3)) };
 } };
 const driver = () => new NativeCaptureUpload(new WorkspaceDocument(store, partition), { assertCurrent: async () => {} }, transport, digest);
 await driver().keep({ version: "native-capture-upload.v1", environment: "synthetic_demo", attachment: { id: uploadId, base64: "AQID" },
  jobId, scopeItemId, capturedAtMs: 1, expiresAtMs: 3, contentType: "audio/wav", finalizeCommandId: id(8) });
 await driver().transfer(uploadId);
 // The local routes: assigned jobs, a contractor note, and a small-builder queued upload.
 const localRequests: unknown[] = [];
 const request = async (url: string, init?: RequestInit) => {
  localRequests.push({ url, method: init?.method ?? "GET", redirect: init?.redirect ?? null, cache: init?.cache ?? null, headers: init?.headers ?? null, body: init?.body ? JSON.parse(String(init.body)) : null });
  return { ok: true, status: 503, json: async () => ({}) };
 };
 const body = { version: "log-site-extra.v1", commandId: id(9), note: "Fictional extra skirting", description: "Skirting" };
 const note = { version: "offline-upload.v1", commandId: id(9), jobId, payloadHash: "a".repeat(64), expectedRevision: null, body };
 const api = localApi("http://localhost:4000/", request);
 await api.assignedJobs();
 await api.upload(note);
 const work = { version: "job-work-state-command.v1", commandId: id(10), expectedRevision: 0, action: "finish" };
 await localSmallBuilderQueue("http://localhost:4000/", request).upload({ ...note, commandId: id(10), expectedRevision: 0, body: work });
 return { wire, chunkBytes, captureRequests, localRequests };
}

it("EP-A4b the phone wire is the v1 freeze: schemas, chunk size, the upload request sequence and the local routes", async () => {
 const fileModule = "node:fs"; // the app has no Node types; load node:fs as the core file tests do
 const { readFileSync } = await import(fileModule) as { readFileSync(path: URL, encoding: "utf8"): string };
 const frozen = JSON.parse(readFileSync(new URL("./phone-wire-freeze-v1.json", import.meta.url), "utf8")) as {
  version: string; wire: Record<string, unknown>; chunkBytes: number; captureRequests: unknown[]; localRequests: unknown[] };
 expect(frozen.version).toBe("phone-wire-freeze.v1");
 const live = await phoneWire();
 expect(Object.keys(live.wire).sort()).toEqual(Object.keys(frozen.wire).sort());
 for (const name of Object.keys(frozen.wire)) expect(live.wire[name], name).toEqual(frozen.wire[name]);
 expect(live.chunkBytes).toBe(frozen.chunkBytes);
 expect(live.captureRequests).toEqual(frozen.captureRequests);
 expect(live.localRequests).toEqual(frozen.localRequests);
});
