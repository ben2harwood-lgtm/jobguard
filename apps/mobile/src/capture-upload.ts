import { z } from "zod";
import { offlineCaptureItemV1, planOfflineCaptureUploadV1, transitionOfflineCaptureV1 } from "@jobguard/core";
import { inlineAttachmentV1, MobileClientError, type LocalData } from "./lifecycle-contracts";
import { MediaRefusal, receiptFor, type EncryptedMediaStore } from "./encrypted-media";
import type { NativeAuthority, WorkspaceDocument } from "./workspace-document";

export interface NativeCaptureTransport {
 // The injected transport owns credentials. No tenant or actor is accepted in a capture request.
 transfer(request: unknown): Promise<unknown>;
}
export type FictionalAttachment = { base64: string; contentType: "image/png" | "image/jpeg" | "image/webp" | "audio/wav" };
export type CaptureView = ReturnType<typeof captureViews>[number];

const version = "native-capture-upload.v1" as const;
const time = z.number().int().nonnegative().max(8_640_000_000_000_000);
const offset = z.number().int().nonnegative().max(25_000_000);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const guid = z.guid().transform(id => id.toLowerCase());
const contentType = z.enum(["image/png", "image/jpeg", "image/webp", "audio/wav"]);
const input = z.object({ version: z.literal(version), environment: z.literal("synthetic_demo"),
 attachment: inlineAttachmentV1.extend({ id: guid }), jobId: guid, scopeItemId: guid.nullable(),
 capturedAtMs: time, expiresAtMs: time, finalizeCommandId: guid, contentType }).strict();
const beginReply = z.object({ uploadId: z.guid(), jobId: z.guid(), scopeItemId: z.guid().nullable(),
 clientSha256: digest, capturedAtMs: time, expiresAtMs: time, byteLength: offset, contentType }).strict();
const statusReply = z.object({ version: z.literal("resumable-evidence.v1"),
 state: z.enum(["pending", "quarantined", "verified", "rejected"]), nextOffset: offset }).strict();
const checkedStatus = z.object({ status: statusReply, checkedAtMs: time }).strict();
const appendReply = z.object({ nextOffset: offset }).strict();
const finalizeReply = z.object({ jobId: z.guid(), scopeItemId: z.guid().nullable(), evidenceId: z.guid(),
 objectVersionId: z.string().min(1).max(1024), sha256: digest, byteLength: offset.positive() }).strict();
const refusal = z.object({ outcome: z.enum(["conflict", "rejected", "retry"]) }).strict();
// One bounded inline attachment fits at most three chunks. Use binary bytes on the injected port.
const chunkBytes = 32 * 1024;
// V2-B2C: a restarted server session (after the first expired) asks for 24 hours from the server's "now".
const RESTART_LIFETIME_MS = 24 * 60 * 60 * 1000;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decode(base64: string) {
 const length = base64.length * 3 / 4 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
 const bytes = new Uint8Array(length);
 let target = 0;
 for (let source = 0; source < base64.length; source += 4) {
  const a = alphabet.indexOf(base64[source]!), b = alphabet.indexOf(base64[source + 1]!);
  const c = alphabet.indexOf(base64[source + 2]!), d = alphabet.indexOf(base64[source + 3]!);
  bytes[target++] = (a << 2) | (b >> 4);
  if (c >= 0) bytes[target++] = (b << 4) | (c >> 2);
  if (d >= 0) bytes[target++] = (c << 6) | d;
 }
 return bytes;
}

/** `unreadableId`: the item a send just found unreadable, shown as "Can't be sent: throw away?" (V2-B2C). */
export function captureViews(data: LocalData, unreadableId: string | null = null) {
 return data.captures.map(({ item, upload }) => ({
  uploadId: item.uploadId, jobId: item.jobId, scopeItemId: item.scopeItemId, kind: item.kind,
  status: item.status, isServerProof: item.status === "verified", nextOffset: upload?.nextOffset ?? 0,
  byteLength: item.byteLength, cannotSend: item.uploadId === unreadableId,
 }));
}

type DigestBytes = (bytes: Uint8Array<ArrayBuffer>) => Promise<string>;
export class NativeCaptureUpload {
 constructor(private readonly document: WorkspaceDocument, private readonly authority: NativeAuthority,
  private readonly transport: NativeCaptureTransport, private readonly sha256: DigestBytes,
  private readonly media?: EncryptedMediaStore, private readonly uuid: () => string = () => globalThis.crypto.randomUUID()) {}

 /** Inline fixtures keep their original path; encrypted media is read one stored chunk at a time. */
 private async source(data: LocalData, uploadId: string) {
  const record = data.media.find(m => m.mediaId === uploadId);
  if (record) {
   if (!this.media) throw new MobileClientError("MOBILE_DENIED");
   return { ...await this.media.source(record), encrypted: true };
  }
  const bytes = decode(data.files.find(f => f.id === uploadId)!.base64);
  return { byteLength: bytes.length, sha256: () => this.sha256(bytes), encrypted: false,
   read: async (start: number, end: number) => bytes.slice(start, end) };
 }

 async keep(raw: unknown) {
  const value = input.parse(raw);
  const bytes = decode(value.attachment.base64);
  if (!bytes.length || value.finalizeCommandId === value.attachment.id) throw new MobileClientError("MOBILE_DENIED");
  const item = offlineCaptureItemV1.parse({ version: "offline-capture-item.v1", environment: value.environment,
   uploadId: value.attachment.id, jobId: value.jobId, scopeItemId: value.scopeItemId,
   kind: value.contentType === "audio/wav" ? "voice" : "photo", contentType: value.contentType,
   clientSha256: await this.sha256(bytes), clientMetadata: { deviceCapturedAtMs: value.capturedAtMs },
   byteLength: bytes.length, status: "local_only", serverVerification: null });
  const intent = { finalizeCommandId: value.finalizeCommandId, requestedExpiresAtMs: value.expiresAtMs, serverExpiresAtMs: null, nextOffset: 0 };
  await this.document.transaction(async data => {
   const previous = data.captures.find(c => c.item.uploadId === item.uploadId);
   const file = data.files.find(f => f.id === item.uploadId);
   if (previous) {
    const original = { ...previous.item, status: "local_only", serverVerification: null };
    if (JSON.stringify(original) !== JSON.stringify(item) || file?.base64 !== value.attachment.base64 ||
      previous.upload?.finalizeCommandId !== intent.finalizeCommandId || previous.upload.requestedExpiresAtMs !== intent.requestedExpiresAtMs) {
     throw new MobileClientError("MOBILE_DENIED");
    }
    return { data, result: undefined };
   }
   if (file || data.captures.some(c => c.upload?.finalizeCommandId === intent.finalizeCommandId)) throw new MobileClientError("MOBILE_DENIED");
   return { data: { ...data, unsyncedWork: "present", files: [...data.files, value.attachment],
    captures: [...data.captures, { item, upload: intent }] }, result: undefined };
  });
 }

 async transfer(rawUploadId: string, onProgress?: (rows: CaptureView[]) => void) {
  const uploadId = guid.parse(rawUploadId);
  const partition = this.document.partition;
  await this.authority.assertCurrent(partition);
  let verifiedMedia = false;
  // V2-B2C: set when this item's encrypted key or bytes can't be read; the item is kept, never deleted for it.
  let unreadable = false;
  // A refusal that stops this send but leaves the item as it is (and any progress saved): thrown after the write.
  let stopped: MediaRefusal | null = null;
  const views = await this.document.transaction(async (data, checkpoint) => {
   const index = data.captures.findIndex(c => c.item.uploadId === uploadId);
   const capture = data.captures[index];
   if (!capture?.upload) throw new MobileClientError("MOBILE_DENIED");
   let { item, upload } = capture;
   const updated = () => ({ ...data, captures: data.captures.map((saved, i) => i === index ? { item, upload } : saved) });
   // A verified encrypted photo becomes its receipt in the SAME write; bytes and key are deleted only after it commits.
   const settled = () => source?.encrypted && item.status === "verified" ? receiptFor(updated(), uploadId) : updated();
   const finish = () => { const next = settled(); verifiedMedia = next.media.some(m => m.mediaId === uploadId && m.state === "verified_receipt");
    return { data: next, result: captureViews(next, unreadable ? uploadId : null) }; };
   let source: Awaited<ReturnType<NativeCaptureUpload["source"]>> | null = null;
   if (item.status !== "local_only" && item.status !== "uploading") return finish();
   try { source = await this.source(data, uploadId); }
   catch (error) {
    // H1 OC-01: a key store or file that may come back is a retry: the item is left exactly as it was.
    if (error instanceof MediaRefusal && error.code === "MEDIA_STORE_UNAVAILABLE") { stopped = error; return { data, result: [] }; }
    if (!(error instanceof MediaRefusal && error.code === "MEDIA_UNREADABLE")) throw error;
    unreadable = true; return finish();
   }
   // V2-B2C (decision 4): an encrypted photo is sent only under this run's server-confirmed sign-in check, inside
   // 72 hours. Refused before anything is sent or saved, so the item stays queued exactly as it was.
   if (source.encrypted) {
    try { this.media!.assertSendLease(); }
    catch (error) { if (!(error instanceof MediaRefusal)) throw error; stopped = error; return { data, result: [] }; }
   }
   const currentClientSha256 = await source.sha256();
   let status: z.infer<typeof statusReply> | null = null;
   let checkedAtMs = 0;
   const plan = () => planOfflineCaptureUploadV1({ version: "offline-capture-upload.v1", item, online: true,
    nowMs: checkedAtMs, currentClientSha256, deviceBytesSent: upload.nextOffset,
    server: status && upload.serverExpiresAtMs !== null ? { status, expiresAtMs: upload.serverExpiresAtMs } : null });
   if (plan().step === "conflict" || source.byteLength !== item.byteLength) {
    item = transitionOfflineCaptureV1(item, { type: "conflict" });
    return finish();
   }
   const saveProgress = async () => {
    await checkpoint(updated());
    onProgress?.(captureViews(updated()));
   };
   if (item.status === "local_only") {
    item = transitionOfflineCaptureV1(item, { type: "start_upload" });
    await saveProgress();
   }
   const send = async <T>(action: string, fields: object, schema: z.ZodType<T>) => {
    await this.authority.assertCurrent(partition);
    // H1 OC-01: the 72-hour lease is checked before EVERY request, not once per transfer. One that runs out mid-upload
    // stops before the next request; the progress so far is kept and the same item resumes after a fresh sign-in check.
    if (source!.encrypted) {
     try { this.media!.assertSendLease(); }
     catch (error) { if (!(error instanceof MediaRefusal)) throw error; stopped = error; return null; }
    }
    let reply: unknown;
    // The server session is the item's own id unless the server expired it and a new one was started (V2-B2C).
    const access = { version, uploadId: item.serverUploadId ?? uploadId, jobId: item.jobId };
    try { reply = await this.transport.transfer({ ...access, action, ...fields }); }
    catch { /* An unknown outcome keeps the same intent for status/replay. */ }
    await this.authority.assertCurrent(partition);
    const refused = refusal.safeParse(reply);
    if (refused.success) {
     if (refused.data.outcome === "rejected") item = transitionOfflineCaptureV1(item, { type: "server_rejected" });
     if (refused.data.outcome === "conflict") item = transitionOfflineCaptureV1(item, { type: "conflict" });
     return null;
    }
    const parsed = schema.safeParse(reply);
    return parsed.success ? parsed.data : null;
   };
   // At most one restart: a session the server let expire before the upload finished (V2-B2C).
   for (let session = 0; session < 2; session++) {
    if (upload.serverExpiresAtMs === null) {
     const metadata = { scopeItemId: item.scopeItemId, clientSha256: item.clientSha256,
      capturedAtMs: item.clientMetadata.deviceCapturedAtMs, byteLength: item.byteLength, contentType: item.contentType };
     const begun = await send("begin", { ...metadata, expiresAtMs: upload.requestedExpiresAtMs }, beginReply);
     if (!begun) return finish();
     if (begun.uploadId !== (item.serverUploadId ?? uploadId) || begun.jobId !== item.jobId || begun.expiresAtMs > upload.requestedExpiresAtMs ||
       begun.scopeItemId !== metadata.scopeItemId || begun.clientSha256 !== metadata.clientSha256 ||
       begun.capturedAtMs !== metadata.capturedAtMs || begun.byteLength !== metadata.byteLength || begun.contentType !== metadata.contentType) {
      item = transitionOfflineCaptureV1(item, { type: "conflict" });
      return finish();
     }
     upload = { ...upload, serverExpiresAtMs: begun.expiresAtMs };
     await saveProgress();
    }
    const checked = await send("status", {}, checkedStatus);
    if (!checked) return finish();
    status = checked.status;
    checkedAtMs = checked.checkedAtMs;
    let expired = false;
    while (true) {
     const step = plan();
     if (step.step === "conflict") { item = transitionOfflineCaptureV1(item, { type: "conflict" }); break; }
     // V2-B2C: the server's own clock says the session expired with nothing confirmed (an expired session can't be
     // finalized, so no object exists). The SAME item starts one new server session from byte 0: still one object.
     if (step.step === "review" && step.reason === "expired" && status.state === "pending" && item.serverUploadId === undefined) { expired = true; break; }
     upload = { ...upload, nextOffset: status.nextOffset };
     if (step.step === "review") { item = transitionOfflineCaptureV1(item, { type: "server_rejected" }); break; }
     await saveProgress();
     if (step.step === "append") {
      const bytes = await source.read(step.offset, step.offset + Math.min(step.byteLength, chunkBytes)).catch((error: unknown) => {
       if (error instanceof MediaRefusal && error.code === "MEDIA_UNREADABLE") { unreadable = true; return null; }
       if (error instanceof MediaRefusal && error.code === "MEDIA_STORE_UNAVAILABLE") { stopped = error; return null; }
       throw error;
      });
      if (!bytes) break;
      const end = step.offset + bytes.length;
      const reply = await send("append", { offset: step.offset, bytes }, appendReply);
      if (!reply || reply.nextOffset !== end) break;
      status = { ...status, nextOffset: reply.nextOffset };
      continue;
     }
     // The service quarantines only a complete file. Replay also recovers interruption during validation.
     if (step.step === "finalize" || (step.step === "status" && status.nextOffset === item.byteLength)) {
      const reply = await send("finalize", { commandId: upload.finalizeCommandId }, finalizeReply);
      if (reply) {
       const { jobId, scopeItemId, ...result } = reply;
       item = transitionOfflineCaptureV1(item, jobId === item.jobId && scopeItemId === item.scopeItemId
        ? { type: "server_finalized", result } : { type: "conflict" });
      }
     }
     break;
    }
    if (!expired) return finish();
    // The new session's lifetime runs from the server's "now" (checkedAtMs), never the phone's clock.
    upload = { finalizeCommandId: guid.parse(this.uuid()), requestedExpiresAtMs: checkedAtMs + RESTART_LIFETIME_MS,
     serverExpiresAtMs: null, nextOffset: 0 };
    item = transitionOfflineCaptureV1(item, { type: "server_session_restarted", serverUploadId: guid.parse(this.uuid()) });
    status = null;
    await saveProgress();
   }
   return finish();
  });
  if (stopped) throw stopped;
  // Receipt is durable at this point. A failed deletion is retried by EncryptedMediaStore.cleanup().
  if (verifiedMedia) await this.media?.cleanup().catch(() => undefined);
  return views;
 }
}
