// EP-E-c (E1-E3 plan G4): queue proof at composition level, short of a device. One encrypted store survives
// every "restart" (a fresh module graph and a fresh NativeComposition). A site note queued offline is
// acknowledged after reconnecting, its scope item is resolved, two photos and a voice note resume from their saved
// server offsets after a second restart, finalize returns the phone's own SHA-256, and a revoked authority between
// restarts leaves the queue intact and unsent. All requests go through the real local HTTP transports.
import { expect, it, vi } from "vitest";
import { localApi, localNativeCaptures, localSiteExtraLookup, type LocalRequest } from "./local-api";
import type { NativeCompositionInputs } from "./composition";

vi.mock("react-native", () => ({ SafeAreaView: "SafeAreaView", View: "View", Text: "Text", ScrollView: "ScrollView", TextInput: "TextInput", Button: "Button" }));
vi.mock("expo-crypto", () => ({ CryptoDigestAlgorithm: { SHA256: "SHA-256" },
 digest: (_: string, bytes: Uint8Array<ArrayBuffer>) => crypto.subtle.digest("SHA-256", bytes),
 digestStringAsync: async (_: string, text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))) }));
vi.mock("./native-store", () => ({ openNativeStore: vi.fn() }));

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
const toBase64 = (bytes: Uint8Array) => { let text = ""; for (const byte of bytes) text += String.fromCharCode(byte); return btoa(text); };
const fromBase64 = (base64: string) => Uint8Array.from(atob(base64), char => char.charCodeAt(0));
const base = "http://127.0.0.1:4000/";
const jobId = id(50), noteCommandId = id(51), extraId = id(52), scopeItemId = id(53);

/** A fictional server: the contractor note route, the by-command read and the resumable evidence steps. */
function fakeServer() {
 const notes = new Map<string, { extraId: string; scopeItemId: string }>();
 const uploads = new Map<string, { begin: Record<string, unknown>; bytes: number[] }>();
 const appendOffsets: Array<[string, number]> = [];
 const state = { online: true, appendBudget: Number.POSITIVE_INFINITY, requests: 0 };
 const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
 const request: LocalRequest = async (url, init) => {
  if (!state.online) throw new Error("fictional signal lost");
  state.requests++;
  const path = new URL(url).pathname;
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  if (init?.method === "POST" && path === `/contractor/jobs/${jobId}/site-extras`) {
   notes.set(String(body!.commandId), { extraId, scopeItemId });
   return answer(201, { version: "site-extra-logged.v1", environment: "synthetic_demo", realExternalActions: 0, jobId, extraId, state: "logged" });
  }
  const byCommand = path.match(/^\/contractor\/jobs\/([^/]+)\/site-extras\/by-command\/([^/]+)$/u);
  if (byCommand) {
   const note = byCommand[1] === jobId ? notes.get(byCommand[2]!) : undefined;
   return note ? answer(200, { version: "site-extra-resolved.v1", environment: "synthetic_demo", realExternalActions: 0,
    jobId, commandId: byCommand[2], ...note }) : answer(404, { code: "NOT_FOUND" });
  }
  if (path !== "/native/captures" || !body) return answer(404, { code: "NOT_FOUND" });
  const uploadId = String(body.uploadId);
  const upload = uploads.get(uploadId);
  if (body.action === "begin") {
   // The server binds the upload to the note's extra: an unbound or guessed scope item is refused.
   if (body.scopeItemId !== scopeItemId) return answer(404, { code: "NOT_FOUND" });
   const { version: _v, action: _a, ...begin } = body;
   if (!upload) uploads.set(uploadId, { begin, bytes: [] });
   return answer(200, begin);
  }
  if (!upload) return answer(404, { code: "NOT_FOUND" });
  if (body.action === "status") return answer(200, { status: { version: "resumable-evidence.v1", state: "pending", nextOffset: upload.bytes.length }, checkedAtMs: 1000 });
  if (body.action === "append") {
   if (state.appendBudget <= 0) { state.online = false; throw new Error("fictional signal lost mid-chunk"); }
   state.appendBudget--;
   expect(body.offset).toBe(upload.bytes.length);
   appendOffsets.push([uploadId, upload.bytes.length]);
   upload.bytes.push(...fromBase64(String(body.bytesBase64)));
   return answer(200, { nextOffset: upload.bytes.length });
  }
  const bytes = Uint8Array.from(upload.bytes);
  const digest = await sha256(bytes);
  if (digest !== upload.begin.clientSha256 || bytes.length !== upload.begin.byteLength) return answer(200, { outcome: "rejected" });
  return answer(200, { evidenceId: uploadId, jobId, scopeItemId: upload.begin.scopeItemId, objectVersionId: `fictional-${uploadId}`, sha256: digest, byteLength: bytes.length });
 };
 return { request, state, uploads, appendOffsets };
}

it("survives two restarts, a lost signal and a revoked authority, then finalizes every capture with the phone's own SHA-256", async () => {
 const server = fakeServer();
 const partition = { userId: id(1), tenantId: id(2), membershipId: id(3), mobileSessionId: id(4), deviceInstanceId: "fictional-restart" };
 let saved: string | null = JSON.stringify({ version: "mobile-cache.v1", metadata: { version: "mobile-local-metadata.v1", partition, localSchemaVersion: 1 },
  notes: [], files: [], unsyncedWork: "none" }), n = 100;
 const store = { encryption: "sqlcipher" as const, read: async () => saved, write: async (value: string) => { saved = value; }, close: async () => {} };
 const authority = { revoked: false };
 const policy = { version: "mobile-auth-policy-specimen.v1", environment: "synthetic_demo", policyVersion: "fictional_mobile_auth_policy_v1" as const,
  accessDurationMs: 100, refreshDurationMs: 500, sessionDurationMs: 1000, readLeaseDurationMs: 200 };
 const secure = new Map<string, string>();
 // A restart: a fresh module graph (so no in-memory owner survives) and a fresh composition over the same store.
 const boot = async (online: boolean) => {
  vi.resetModules();
  const { NativeComposition } = await import("./composition");
  const inputs: NativeCompositionInputs = { partition, store, online, authEpoch: 0, uuid: () => id(++n),
   source: { assertCurrent: async () => { if (authority.revoked) throw new Error("fictional membership revoked"); },
    load: async () => { throw new Error("not used"); } },
   queue: { transport: localApi(base, server.request), hash: { sha256: async text => sha256(new TextEncoder().encode(text)) },
    review: { load: async () => { throw new Error("not used"); }, open: () => {} } },
   captureUpload: { transport: localNativeCaptures(base, server.request) },
   lifecycle: { provider: { exchange: vi.fn(), rotate: vi.fn(), reconnect: vi.fn(), deviceCommand: vi.fn() },
    vault: { get: async key => secure.get(key) ?? null, set: async (key, value) => { secure.set(key, value); }, remove: async key => { secure.delete(key); } },
    resources: { open: async () => store, destroy: async () => { saved = null; } },
    options: { enabled: true, environment: "synthetic_demo", policy, uuid: () => id(++n), deviceInstanceId: partition.deviceInstanceId,
     clock: () => ({ status: "trusted_fixture", nowMs: 1000 }), partitionKey: async () => partition.deviceInstanceId } } } as NativeCompositionInputs;
  return new NativeComposition(inputs).binding;
 };
 const lookup = localSiteExtraLookup(base, server.request);
 const captures = [
  { uploadId: id(60), finalizeCommandId: id(61), contentType: "image/jpeg" as const, length: 70_000 },
  { uploadId: id(62), finalizeCommandId: id(63), contentType: "image/png" as const, length: 40_000 },
  { uploadId: id(64), finalizeCommandId: id(65), contentType: "audio/wav" as const, length: 5_000 },
 ].map(c => ({ ...c, bytes: Uint8Array.from({ length: c.length }, (_, i) => (i * 31 + c.length) & 255) }));
 const stored = () => JSON.parse(saved!) as { queue: Array<{ reconciliation: { item: { status: string } } }>;
  captures: Array<{ item: { uploadId: string; status: string; scopeItemId: string | null; serverVerification: { sha256: string } | null }; upload: { nextOffset: number } }> };
 const row = (uploadId: string) => stored().captures.find(c => c.item.uploadId === uploadId)!;

 // 1. Offline on site: the note is queued and each capture is kept against the note's command id.
 const offline = await boot(false);
 await offline.queue!.enqueue(jobId, { version: "log-site-extra.v1", commandId: noteCommandId,
  note: "Fictional extra found behind the kitchen wall", description: "Fictional extra" });
 for (const c of captures) {
  await offline.captureUpload!.keep({ version: "native-capture-upload.v1", environment: "synthetic_demo",
   attachment: { id: c.uploadId, base64: toBase64(c.bytes) }, jobId, scopeItemId: null, capturedAtMs: 1,
   expiresAtMs: 10_000_000, finalizeCommandId: c.finalizeCommandId, contentType: c.contentType }, { noteCommandId });
 }
 await expect(offline.captureUpload!.transfer(captures[0]!.uploadId)).rejects.toMatchObject({ code: "MOBILE_DENIED" });
 expect(server.state.requests).toBe(0);

 // 2. First restart, signal back: the note is acknowledged and the scope item resolved, then the signal drops mid-upload.
 const first = await boot(true);
 await first.queue!.flushOne(1000);
 expect(stored().queue[0]!.reconciliation.item.status).toBe("recorded");
 for (const c of captures) await expect(first.captureUpload!.resolveScope(c.uploadId, lookup)).resolves.toBe(true);
 expect(captures.map(c => row(c.uploadId).item.scopeItemId)).toEqual([scopeItemId, scopeItemId, scopeItemId]);
 for (const [c, budget] of [[captures[0]!, 1], [captures[1]!, 1], [captures[2]!, 0]] as const) {
  server.state.online = true;
  server.state.appendBudget = budget;
  await first.captureUpload!.transfer(c.uploadId);
 }
 expect(captures.map(c => [row(c.uploadId).item.status, row(c.uploadId).upload.nextOffset]))
  .toEqual([["uploading", 32_768], ["uploading", 32_768], ["uploading", 0]]);

 // 3. Second restart with the membership revoked: nothing is sent and the saved queue is unchanged.
 authority.revoked = true;
 server.state.online = true;
 server.state.appendBudget = Number.POSITIVE_INFINITY;
 const before = saved, requests = server.state.requests;
 const revoked = await boot(true);
 for (const c of captures) await expect(revoked.captureUpload!.transfer(c.uploadId)).rejects.toThrow();
 await expect(revoked.queue!.flushOne(1000)).rejects.toThrow();
 expect(server.state.requests).toBe(requests);
 expect(saved).toBe(before);

 // 4. Third restart with authority restored: each capture resumes from its saved server offset and finalizes.
 authority.revoked = false;
 const resumed = await boot(true);
 const offsetsBefore = server.appendOffsets.length;
 for (const c of captures) await resumed.captureUpload!.transfer(c.uploadId);
 expect(server.appendOffsets.slice(offsetsBefore)).toEqual([
  [captures[0]!.uploadId, 32_768], [captures[0]!.uploadId, 65_536], [captures[1]!.uploadId, 32_768], [captures[2]!.uploadId, 0]]);
 for (const c of captures) {
  expect(row(c.uploadId).item.status).toBe("verified");
  expect(row(c.uploadId).item.serverVerification!.sha256).toBe(await sha256(c.bytes));
  expect(Uint8Array.from(server.uploads.get(c.uploadId)!.bytes)).toEqual(c.bytes);
 }
}, 30_000);
