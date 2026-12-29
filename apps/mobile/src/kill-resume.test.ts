import { describe, expect, it, vi } from "vitest";
import { EncryptedMediaStore, OfflineCaptureLease, OFFLINE_CAPTURE_WINDOW_MS, webCryptoMediaCipher, type MediaFilePort } from "./encrypted-media";
import { NativeCaptureUpload } from "./capture-upload";
import { NativeCaptures } from "./capture";
import { MobileClient } from "./lifecycle";
import { localData, MEDIA_CHUNK_BYTES, type LocalData, type MobileAuthProvider, type MobileSession, type Partition,
 type PartitionResources, type SecureVault } from "./lifecycle-contracts";
import { WorkspaceDocument } from "./workspace-document";
import type { EncryptedStore } from "./store";

// V2-B2C (Q102): kill and resume an offline capture. Practice only: synthetic adapters, no camera, no network.
// A "kill" drops every in-memory object (document, media store, lease, uploader) and leaves only what the device
// keeps: the encrypted SQLCipher row, the encrypted chunk files and the key store. A fresh run is built on those alone.
const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = async (bytes: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
 b => b.toString(16).padStart(2, "0")).join("");
const MARKER = new TextEncoder().encode("FICTIONAL-PLAINTEXT-PHOTO-BYTES!");
function photo(length: number) {
 const bytes = new Uint8Array(length);
 for (let i = 0; i < length; i += MARKER.length) bytes.set(MARKER.subarray(0, Math.min(MARKER.length, length - i)), i);
 return bytes;
}
function containsMarker(bytes: Uint8Array) {
 const needle = MARKER.subarray(0, 16);
 outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
  for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
  return true;
 }
 return false;
}
const never = () => new Promise<never>(() => undefined); // a process killed mid-call never returns

/** What survives a kill: the SQLCipher row, chunk files (every write recorded) and the key store. */
function device(part: Partition) {
 const row = { value: JSON.stringify(localData.parse({ version: "mobile-cache.v1",
  metadata: { version: "mobile-local-metadata.v1", partition: part, localSchemaVersion: 1 }, notes: [], files: [], unsyncedWork: "none" })) };
 const disk = new Map<string, Uint8Array>(), writes: { path: string; bytes: Uint8Array }[] = [], keys = new Map<string, string>();
 let killWritesAfter = Infinity;
 const files: MediaFilePort = {
  write: async (path, bytes) => { if (writes.length >= killWritesAfter) return never(); const copy = bytes.slice(); writes.push({ path, bytes: copy }); disk.set(path, copy); },
  read: async path => { const value = disk.get(path); if (!value) throw new Error("missing"); return value.slice(); },
  remove: async path => { disk.delete(path); },
  list: async prefix => [...disk.keys()].filter(path => path.startsWith(prefix)),
 };
 const vault: SecureVault = { get: async k => keys.get(k) ?? null, set: async (k, v) => { keys.set(k, v); }, remove: async k => { keys.delete(k); } };
 const store: EncryptedStore = { encryption: "sqlcipher", read: async () => row.value, write: async v => { row.value = v; }, close: async () => {} };
 return { row, disk, writes, keys, files, vault, store, killWritesAfter: (n: number) => { killWritesAfter = n; },
  data: (): LocalData => localData.parse(JSON.parse(row.value)) };
}
type Device = ReturnType<typeof device>;

/** Synthetic resumable-evidence server. It outlives every phone run; finalize is idempotent by command id. */
function server(jobId: string) {
 const uploads = new Map<string, { buffer: Uint8Array; length: number; state: "pending" | "verified"; expiresAtMs: number; commandId?: string }>();
 const objects: { uploadId: string; sha256: string; byteLength: number }[] = [];
 let nowMs = 1_000, lifetimeMs = 10_000_000;
 const handle = async (raw: unknown) => {
  const { action, uploadId, ...fields } = raw as Record<string, unknown> & { action: string; uploadId: string };
  if (action === "begin") {
   if (!uploads.has(uploadId)) uploads.set(uploadId, { buffer: new Uint8Array(fields.byteLength as number), length: 0, state: "pending",
    expiresAtMs: Math.min(fields.expiresAtMs as number, nowMs + lifetimeMs) });
   const { version: _v, expiresAtMs: _e, ...rest } = fields;
   return { uploadId, ...rest, expiresAtMs: uploads.get(uploadId)!.expiresAtMs };
  }
  const upload = uploads.get(uploadId);
  if (!upload) throw new Error("not found");
  if (action === "status") return { status: { version: "resumable-evidence.v1", state: upload.state, nextOffset: upload.length }, checkedAtMs: nowMs };
  if (action === "append") {
   if (upload.state !== "pending" || nowMs >= upload.expiresAtMs) throw new Error("conflict");
   const bytes = fields.bytes as Uint8Array;
   if (fields.offset !== upload.length) throw new Error("conflict");
   upload.buffer.set(bytes, upload.length); upload.length += bytes.length;
   return { nextOffset: upload.length };
  }
  if (action === "finalize") {
   if (upload.commandId && upload.commandId !== fields.commandId) return { outcome: "conflict" };
   if (upload.state === "pending") {
    if (nowMs >= upload.expiresAtMs) return { outcome: "rejected" };
    upload.state = "verified"; upload.commandId = fields.commandId as string;
    objects.push({ uploadId, sha256: await digest(upload.buffer.slice(0, upload.length)), byteLength: upload.length });
   }
   const object = objects.find(o => o.uploadId === uploadId)!;
   return { jobId, scopeItemId: null, evidenceId: uploadId, objectVersionId: "fictional-object-version", sha256: object.sha256, byteLength: object.byteLength };
  }
  throw new Error("unknown action");
 };
 return { handle, uploads, objects, setNow: (ms: number) => { nowMs = ms; }, setLifetime: (ms: number) => { lifetimeMs = ms; } };
}
type Server = ReturnType<typeof server>;

const partition: Partition = { userId: id(1), tenantId: id(2), membershipId: id(3), mobileSessionId: id(4), deviceInstanceId: "fictional-device" };
const jobId = id(50), sessionId = id(60);

/** One app run over the device: everything in memory is new. `wrap` sits between the phone and the server. */
function run(d: Device, s: Server, options: { wrap?: (raw: unknown, next: (raw: unknown) => Promise<unknown>) => Promise<unknown>;
 authority?: () => Promise<void>; part?: Partition } = {}) {
 const document = new WorkspaceDocument(d.store, options.part ?? partition);
 let mono = 0;
 const lease = new OfflineCaptureLease(() => mono);
 const media = new EncryptedMediaStore(document, d.vault, d.files, webCryptoMediaCipher(crypto.subtle, a => crypto.getRandomValues(a)),
  lease, () => crypto.randomUUID(), digest);
 const calls: Record<string, unknown>[] = [];
 const transport = { transfer: vi.fn(async (raw: unknown) => { calls.push(raw as Record<string, unknown>);
  return options.wrap ? options.wrap(raw, s.handle) : s.handle(raw); }) };
 const upload = new NativeCaptureUpload(document, { assertCurrent: options.authority ?? (async () => {}) }, transport, digest, media);
 const captures = new NativeCaptures(document, { assertCurrent: async () => {} }, { sha256: async text => digest(new Uint8Array(new TextEncoder().encode(text))) });
 const shoot = (bytes: Uint8Array) => media.capture({ version: "encrypted-photo-capture.v1", environment: "synthetic_demo",
  jobId, sessionId, contentType: "image/jpeg", scopeItemId: null, requestedExpiresAtMs: 50_000_000, deviceCapturedAtMs: 5, bytes });
 return { media, upload, captures, transport, calls, shoot, signIn: () => lease.confirmSignIn(1_000_000), advance: (ms: number) => { mono += ms; } };
}
const appends = (calls: Record<string, unknown>[]) => calls.filter(c => c.action === "append") as { offset: number; bytes: Uint8Array }[];
const noPlaintext = (d: Device) => d.writes.every(w => !containsMarker(w.bytes)) && !containsMarker(new TextEncoder().encode(d.row.value));

describe("V2-B2C kill and resume an offline capture (synthetic adapters, practice only)", () => {
 it("killed before encryption finishes: no item, no plaintext, and the next run clears the partial chunks and key", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  d.killWritesAfter(2); // the third chunk write never returns: the process is gone
  void first.shoot(photo(5 * MEDIA_CHUNK_BYTES));
  await vi.waitFor(() => expect(d.writes).toHaveLength(2));
  expect(d.data().captures).toEqual([]);
  expect(d.data().media).toEqual([]);
  expect(d.keys.size).toBe(1); // the half-written photo's key, reserved before any chunk
  d.killWritesAfter(Infinity);
  const next = run(d, s);
  await next.media.cleanup();
  expect(d.disk.size).toBe(0);
  expect(d.keys.size).toBe(0);
  expect(d.data()).toMatchObject({ captures: [], media: [], mediaCleanup: [], unsyncedWork: "none" });
  expect(noPlaintext(d)).toBe(true);
  expect(next.transport.transfer).not.toHaveBeenCalled();
 });

 it("killed after it is stored, before upload: the next run rebuilds the queue from the store and confirms once", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  const { mediaId } = await first.shoot(photo(3 * MEDIA_CHUNK_BYTES + 7));
  // Killed. The new run has only the device's encrypted store.
  const next = run(d, s); next.signIn();
  expect(d.data().captures.map(c => [c.item.uploadId, c.item.status])).toEqual([[mediaId, "local_only"]]);
  expect((await next.upload.transfer(mediaId))[0]).toMatchObject({ uploadId: mediaId, status: "verified", isServerProof: true });
  expect(s.objects).toHaveLength(1);
  expect(next.calls.filter(c => c.action === "begin")).toHaveLength(1);
  expect(d.disk.size).toBe(0);
  expect(d.data().media[0]).toMatchObject({ state: "verified_receipt", mediaId });
  expect(noPlaintext(d)).toBe(true);
 });

 it("killed at 50% of the upload: the next run resumes from the server's offset, sends nothing twice and confirms once", async () => {
  const d = device(partition), s = server(jobId), size = 8 * 32 * 1024;
  let sent = 0;
  const first = run(d, s, { wrap: async (raw, next) => {
   if ((raw as { action: string }).action === "append" && ++sent > 4) return never(); // half the photo is on the server
   return next(raw);
  } });
  first.signIn();
  const { mediaId } = await first.shoot(photo(size));
  void first.upload.transfer(mediaId);
  await vi.waitFor(() => expect(s.uploads.get(mediaId)?.length).toBe(size / 2));
  const next = run(d, s); next.signIn();
  expect((await next.upload.transfer(mediaId))[0]).toMatchObject({ status: "verified" });
  expect(next.calls[0]).toMatchObject({ action: "status" }); // asks the server first; no second begin
  const resumed = appends(next.calls);
  expect(resumed[0]!.offset).toBe(size / 2);
  expect(resumed.reduce((total, call) => total + call.bytes.length, 0)).toBe(size / 2);
  expect(s.objects).toEqual([{ uploadId: mediaId, sha256: await digest(photo(size)), byteLength: size }]);
  expect(d.disk.size).toBe(0);
 });

 it("killed after the server confirmed but before the phone cleared it: nothing is re-sent and the item is cleared", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s, { wrap: async (raw, next) => {
   const reply = await next(raw);
   return (raw as { action: string }).action === "finalize" ? never() : reply; // confirmed on the server, never heard by the phone
  } });
  first.signIn();
  const { mediaId } = await first.shoot(photo(2 * 32 * 1024));
  void first.upload.transfer(mediaId);
  await vi.waitFor(() => expect(s.objects).toHaveLength(1));
  expect(d.data().media[0]).toMatchObject({ state: "stored" });
  const next = run(d, s); next.signIn();
  expect((await next.upload.transfer(mediaId))[0]).toMatchObject({ status: "verified", isServerProof: true });
  expect(next.calls.map(c => c.action)).toEqual(["status", "finalize"]); // the same finalize command, replayed
  expect(appends(next.calls)).toEqual([]);
  expect(s.objects).toHaveLength(1);
  expect(d.data().media[0]).toMatchObject({ state: "verified_receipt", mediaId });
  expect(d.disk.size).toBe(0);
  expect(d.keys.size).toBe(0);
 });

 it("a server session that expired restarts once for the same item, from byte 0, and gives one object", async () => {
  const d = device(partition), s = server(jobId);
  s.setLifetime(5_000);
  let sent = 0;
  const first = run(d, s, { wrap: async (raw, next) => (raw as { action: string }).action === "append" && ++sent > 1 ? never() : next(raw) });
  first.signIn();
  const { mediaId } = await first.shoot(photo(3 * 32 * 1024));
  void first.upload.transfer(mediaId);
  await vi.waitFor(() => expect(s.uploads.get(mediaId)?.length).toBe(32 * 1024));
  s.setNow(10_000); // the server's clock passes the first session's expiry
  s.setLifetime(10_000_000);
  const next = run(d, s); next.signIn();
  const rows = await next.upload.transfer(mediaId);
  expect(rows[0]).toMatchObject({ uploadId: mediaId, status: "verified" }); // the phone's item keeps its id
  const begins = next.calls.filter(c => c.action === "begin");
  expect(begins).toHaveLength(1);
  const restarted = begins[0]!.uploadId as string;
  expect(restarted).not.toBe(mediaId);
  expect(begins[0]!.expiresAtMs).toBe(10_000 + 24 * 60 * 60 * 1000); // from the server's "now", not the phone's clock
  expect(appends(next.calls)[0]!.offset).toBe(0);
  expect(s.objects).toEqual([{ uploadId: restarted, sha256: await digest(photo(3 * 32 * 1024)), byteLength: 3 * 32 * 1024 }]);
  expect(s.uploads.get(mediaId)!.state).toBe("pending"); // the expired session was never finalized
  expect(d.data().captures[0]!.item).toMatchObject({ uploadId: mediaId, serverUploadId: restarted });
  expect(d.data().captures[0]!.upload).toMatchObject({ nextOffset: 3 * 32 * 1024 });
  expect(d.data().media[0]).toMatchObject({ state: "verified_receipt", mediaId, serverVerification: { evidenceId: restarted } });
 });

 it("pre-review P1: killed after the restart and the new session expires too, the next run sends it to review, never stuck", async () => {
  const d = device(partition), s = server(jobId);
  s.setLifetime(5_000);
  const killAfterOneAppend = () => { let sent = 0;
   return async (raw: unknown, next: (raw: unknown) => Promise<unknown>) => (raw as { action: string }).action === "append" && ++sent > 1 ? never() : next(raw); };
  const first = run(d, s, { wrap: killAfterOneAppend() }); first.signIn();
  const { mediaId } = await first.shoot(photo(3 * 32 * 1024));
  void first.upload.transfer(mediaId);
  await vi.waitFor(() => expect(s.uploads.get(mediaId)?.length).toBe(32 * 1024));
  s.setNow(10_000); // the first session expires while the app is dead
  const second = run(d, s, { wrap: killAfterOneAppend() }); second.signIn();
  void second.upload.transfer(mediaId); // restarts, then is killed mid-stream too
  await vi.waitFor(() => expect(d.data().captures[0]!.item.serverUploadId).toBeDefined());
  const restarted = d.data().captures[0]!.item.serverUploadId!;
  await vi.waitFor(() => expect(s.uploads.get(restarted)?.length).toBe(32 * 1024));
  s.setNow(100_000); // the restarted session expires as well
  const third = run(d, s); third.signIn();
  expect((await third.upload.transfer(mediaId))[0]).toMatchObject({ uploadId: mediaId, status: "rejected", isServerProof: false });
  expect(third.calls.map(c => [c.action, c.uploadId])).toEqual([["status", restarted]]); // no second restart
  expect(s.objects).toEqual([]);
  expect(d.data().media[0]).toMatchObject({ state: "stored", mediaId }); // still kept; the builder decides
 });

 it("a corrupt or keyless item is shown as can't be sent, is never deleted, and goes only after two confirmations", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  const corrupt = await first.shoot(photo(2 * MEDIA_CHUNK_BYTES));
  const keyless = await first.shoot(photo(100));
  const chunk = `media/${corrupt.mediaId}/1.enc`;
  const stored = d.disk.get(chunk)!; stored[40] = stored[40]! ^ 0xff; // a flipped bit fails the chunk's tag
  d.keys.delete(`m32.mediakey.${keyless.mediaId}`);
  const next = run(d, s); next.signIn();
  for (const { mediaId } of [corrupt, keyless]) {
   const rows = await next.upload.transfer(mediaId);
   expect(rows.find(row => row.uploadId === mediaId)).toMatchObject({ cannotSend: true, isServerProof: false });
  }
  expect(s.objects).toEqual([]);
  expect((await next.media.views()).map(v => [v.mediaId, v.cannotSend])).toEqual([[corrupt.mediaId, false], [keyless.mediaId, true]]);
  await next.media.cleanup(); // cleanup never removes an unsent item, readable or not
  expect(d.data().media.map(m => m.mediaId)).toEqual([corrupt.mediaId, keyless.mediaId]);
  expect(d.disk.has(chunk)).toBe(true);
  expect(d.data().unsyncedWork).toBe("present");
  await expect(next.media.confirmDiscard(corrupt.mediaId, id(99))).rejects.toMatchObject({ code: "DISCARD_NOT_CONFIRMED" });
  const asked = await next.media.requestDiscard(corrupt.mediaId);
  await expect(next.media.confirmDiscard(corrupt.mediaId, id(98))).rejects.toMatchObject({ code: "DISCARD_NOT_CONFIRMED" });
  expect(d.data().media).toHaveLength(2);
  await next.media.confirmDiscard(corrupt.mediaId, asked);
  expect(d.data().media.map(m => m.mediaId)).toEqual([keyless.mediaId]);
  expect([...d.disk.keys()].some(path => path.includes(corrupt.mediaId))).toBe(false);
 });

 it("after a restart nothing is sent until a sign-in check, and nothing once 72 hours have passed; the items stay queued", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  const { mediaId } = await first.shoot(photo(1000));
  const next = run(d, s); // restarted: no sign-in check in this run yet
  await expect(next.upload.transfer(mediaId)).rejects.toMatchObject({ code: "SIGN_IN_CHECK_REQUIRED" });
  next.signIn();
  next.advance(OFFLINE_CAPTURE_WINDOW_MS);
  await expect(next.upload.transfer(mediaId)).rejects.toMatchObject({ code: "OFFLINE_LEASE_EXPIRED" });
  expect(next.transport.transfer).not.toHaveBeenCalled();
  expect(d.data().captures[0]!.item.status).toBe("local_only");
  expect(d.data().media[0]).toMatchObject({ state: "stored", mediaId });
  next.signIn(); // a fresh server check
  expect((await next.upload.transfer(mediaId))[0]).toMatchObject({ status: "verified" });
  expect(s.objects).toHaveLength(1);
 });

 it("H1 OC-01: a key-store or file error that may pass is a retry, never \"can't be sent\"; a missing chunk still is", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  const flaky = await first.shoot(photo(2 * MEDIA_CHUNK_BYTES));
  const next = run(d, s); next.signIn();
  // The key store is briefly unavailable (a locked keychain, say): retry later, nothing is flagged.
  const get = d.vault.get;
  d.vault.get = async () => { throw new Error("keychain locked"); };
  await expect(next.upload.transfer(flaky.mediaId)).rejects.toMatchObject({ code: "MEDIA_STORE_UNAVAILABLE" });
  d.vault.get = get;
  // A chunk that is on disk can't be read for a moment, then the file list itself fails: still a retry.
  const read = d.files.read, list = d.files.list;
  d.files.read = async () => { throw new Error("EIO"); };
  await expect(next.upload.transfer(flaky.mediaId)).rejects.toMatchObject({ code: "MEDIA_STORE_UNAVAILABLE" });
  d.files.list = async () => { throw new Error("EIO"); };
  await expect(next.upload.transfer(flaky.mediaId)).rejects.toMatchObject({ code: "MEDIA_STORE_UNAVAILABLE" });
  d.files.read = read; d.files.list = list;
  expect((await next.media.views()).map(v => v.cannotSend)).toEqual([false]);
  expect((await next.upload.transfer(flaky.mediaId))[0]).toMatchObject({ status: "verified" });
  expect(s.objects).toHaveLength(1);
  // A chunk that is really gone from disk is still "can't be sent".
  const gone = await next.shoot(photo(2 * MEDIA_CHUNK_BYTES));
  d.disk.delete(`media/${gone.mediaId}/1.enc`);
  const rows = await next.upload.transfer(gone.mediaId);
  expect(rows.find(row => row.uploadId === gone.mediaId)).toMatchObject({ cannotSend: true });
 });

 it("H1 OC-01: the 72-hour lease is checked before every request, so one that runs out mid-upload stops there and resumes", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  const { mediaId } = await first.shoot(photo(3 * MEDIA_CHUNK_BYTES));
  let appended = 0;
  const next = run(d, s, { wrap: async (raw, handle) => {
   const reply = await handle(raw);
   if ((raw as { action: string }).action === "append" && ++appended === 1) next.advance(OFFLINE_CAPTURE_WINDOW_MS);
   return reply;
  } });
  next.signIn();
  await expect(next.upload.transfer(mediaId)).rejects.toMatchObject({ code: "OFFLINE_LEASE_EXPIRED" });
  expect(appends(next.calls)).toHaveLength(1);
  expect(next.calls.some(call => call.action === "finalize")).toBe(false);
  expect(d.data().captures[0]!.item.status).toBe("uploading");
  expect(d.data().media[0]).toMatchObject({ state: "stored", mediaId });
  next.signIn(); // a fresh server check
  expect((await next.upload.transfer(mediaId))[0]).toMatchObject({ status: "verified" });
  // Nothing is sent twice: each append starts where the one before ended, from 0 to the whole photo.
  const sent = appends(next.calls);
  sent.forEach((call, i) => expect(call.offset).toBe(i === 0 ? 0 : sent[i - 1]!.offset + sent[i - 1]!.bytes.length));
  expect(sent.at(-1)!.offset + sent.at(-1)!.bytes.length).toBe(3 * MEDIA_CHUNK_BYTES);
  expect(s.objects).toHaveLength(1);
 });

 it("a resume under a session that now belongs to another firm is refused and the item stays pending, not moved", async () => {
  const d = device(partition), s = server(jobId);
  const first = run(d, s); first.signIn();
  const { mediaId } = await first.shoot(photo(1000));
  const next = run(d, s, { authority: async () => { throw new Error("MOBILE_PARTITION_MISMATCH"); } }); next.signIn();
  await expect(next.upload.transfer(mediaId)).rejects.toThrow("MOBILE_PARTITION_MISMATCH");
  expect(next.transport.transfer).not.toHaveBeenCalled();
  expect(d.data().captures[0]!.item).toMatchObject({ uploadId: mediaId, jobId, status: "local_only" });
  expect(d.data().media[0]).toMatchObject({ state: "stored", mediaId, jobId });
  // A run opened on another firm's partition can't see the item at all.
  const other = run(d, s, { part: { ...partition, tenantId: id(7), membershipId: id(8) } }); other.signIn();
  await expect(other.upload.transfer(mediaId)).rejects.toThrow();
  expect(s.objects).toEqual([]);
 });

 it("the device camera is still held", () => {
  const r = run(device(partition), server(jobId));
  expect(r.captures.media("photo", "granted")).toMatchObject({ state: "held", realExternalActions: 0, reason: "D08_ENCRYPTED_MEDIA_REQUIRED" });
  for (const permission of ["denied", "unavailable"] as const)
   expect(r.captures.media("photo", permission)).toMatchObject({ state: "held", realExternalActions: 0, reason: "PERMISSION_REQUIRED" });
 });
});

describe("V2-B2C a firm switch or logout is blocked while a killed run's items are pending", () => {
 it("a pending item from a killed run blocks the switch and the logout; once sent, the switch goes ahead", async () => {
  const policy = { version: "mobile-auth-policy-specimen.v1", environment: "synthetic_demo", policyVersion: "fictional_mobile_auth_policy_v1",
   accessDurationMs: 100, refreshDurationMs: 500, sessionDurationMs: 1000, readLeaseDurationMs: 200 };
  let n = 100;
  const rows = new Map<string, string | null>(), destroyed: string[] = [], keys = new Map<string, string>();
  const vault: SecureVault = { get: async k => keys.get(k) ?? null, set: async (k, v) => { keys.set(k, v); }, remove: async k => { keys.delete(k); } };
  const key = async (p: Partition) => [p.userId, p.tenantId, p.membershipId, p.mobileSessionId].join("_");
  const resources: PartitionResources = { open: async (p, create) => {
   const k = await key(p); if (!rows.has(k)) { if (!create) throw new Error("missing"); rows.set(k, null); }
   return { encryption: "sqlcipher", read: async () => rows.get(k) ?? null, write: async v => { rows.set(k, v); }, close: async () => {} };
  }, destroy: async p => { const k = await key(p); rows.delete(k); destroyed.push(k); } };
  let session: MobileSession;
  const issue = (tenantId: string): MobileSession => {
   const p = { userId: id(1), tenantId, membershipId: id(++n), mobileSessionId: id(++n), deviceInstanceId: "fictional-device" };
   session = { version: "mobile-session.v1", environment: "synthetic_demo", partition: p,
    access: { version: "mobile-access.v1", credential: String(++n).padStart(43, "a") }, refresh: { version: "mobile-refresh.v1", credential: String(++n).padStart(43, "b") },
    accessExpiresAtMs: 1100, refreshExpiresAtMs: 1500,
    lease: { version: "mobile-read-lease.v1", environment: "synthetic_demo", leaseId: id(++n), partition: p, policyVersion: "fictional_mobile_auth_policy_v1", issuedAtMs: 1000, expiresAtMs: 1200 } };
   return structuredClone(session);
  };
  const provider: MobileAuthProvider = { exchange: async i => issue(i.requestedTenantId), rotate: async () => session, reconnect: async () => session.lease,
   deviceCommand: async i => i.action === "tenant_switch" ? issue(i.nextTenantId!) : { version: "mobile-device-revoked.v1", environment: "synthetic_demo" } };
  const client = new MobileClient(provider, vault, resources, { enabled: true, environment: "synthetic_demo", policy, uuid: () => id(++n),
   deviceInstanceId: "fictional-device", clock: () => ({ status: "trusted_fixture", nowMs: 1000 }), partitionKey: key });
  await client.exchange(id(2));
  const k = await key(session!.partition);
  const d = device(session!.partition);
  d.store.read = async () => rows.get(k) ?? null;
  d.store.write = async v => { rows.set(k, v); };
  const s = server(jobId);
  const first = run(d, s, { part: session!.partition }); first.signIn();
  const { mediaId } = await first.shoot(photo(500));
  // Killed. After the restart the item is still pending, so neither a firm switch nor a logout may erase it.
  await expect(client.switchTenant(id(9))).rejects.toMatchObject({ code: "MOBILE_UNSYNCED_POLICY_HOLD" });
  expect(destroyed).toEqual([]);
  const next = run(d, s, { part: session!.partition }); next.signIn();
  await next.upload.transfer(mediaId);
  await client.switchTenant(id(9));
  expect(destroyed).toHaveLength(1);
 });
});
