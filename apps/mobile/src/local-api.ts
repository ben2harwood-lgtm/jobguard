import { z } from "zod";
import { logSiteExtraV1, offlineUploadResultV1, offlineUploadV1, siteExtraLoggedV1 } from "@jobguard/core";
import type { SyncTransport } from "./sync";
import type { NativeQueueTransport } from "./durable-queue";
import type { NativeCaptureTransport, SiteExtraLookup } from "./capture-upload";
export type LocalRequest = (url: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;
const noteUpload = z.object({ version: z.literal("offline-upload.v1"), commandId: z.guid(), jobId: z.guid(),
 payloadHash: z.string().regex(/^[a-f0-9]{64}$/u), expectedRevision: z.null(), body: logSiteExtraV1 }).strict();
/** Injected authenticated request owns ephemeral session transport; no sign-in substitute.
 * M3-1 note transport uses the contractor's owning route. M3-4 /offline/uploads requires
 * a separate small-builder practice principal and must not be used to bypass that boundary.
 */
function localOrigin(base: string) {
 const url = new URL(base);
 if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "10.0.2.2"].includes(url.hostname) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("LOCAL_API_ONLY");
 return url;
}
export function localApi(base: string, request: LocalRequest): SyncTransport {
 const url = localOrigin(base);
 return {
  assignedJobs: async () => { const r = await request(new URL("contractor/site/jobs", url).href, { cache: "no-store", redirect: "error" }); if (!r.ok) throw new Error("AUTHORIZED_READ_REFUSED"); return r.json(); },
  upload: async raw => {
   const envelope = noteUpload.parse(raw);
   if (envelope.commandId !== envelope.body.commandId) throw new Error("QUEUE_BINDING_INVALID");
   const r = await request(new URL(`contractor/jobs/${envelope.jobId}/site-extras`, url).href, { method: "POST", redirect: "error", cache: "no-store", headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" }, body: JSON.stringify(envelope.body) });
   const reply = await r.json();
   if (r.status === 201 || r.status === 200) {
    const result = siteExtraLoggedV1.parse(reply);
    if (result.jobId !== envelope.jobId) throw new Error("READ_BINDING_INVALID");
    return { version: "offline-upload-result.v1", commandId: envelope.commandId, state: "acknowledged", code: "RECORDED", realExternalActions: 0 };
   }
   const code = reply && typeof reply === "object" && "code" in reply ? reply.code : null;
   const mapped = r.status === 401 || r.status === 403 || r.status === 404 ? ["rejected", "PERMISSION_REVOKED"]
    : r.status === 409 && code === "IDEMPOTENCY_CONFLICT" ? ["conflict", "IDEMPOTENCY_CONFLICT"]
    : r.status === 409 && code === "JOB_NOT_LIVE" ? ["conflict", "COMPLETION_CONFLICT"]
    : r.status === 400 || r.status === 422 ? ["rejected", "INVALID_INTENT"] : ["retryable", "UNAVAILABLE"];
   return { version: "offline-upload-result.v1", commandId: envelope.commandId, state: mapped[0], code: mapped[1], realExternalActions: 0 };
  },
 };
}

/** Only an authenticated synthetic small-builder request belongs on this transport. */
export function localSmallBuilderQueue(base: string, request: LocalRequest): NativeQueueTransport {
 const url = localOrigin(base);
 return { upload: async raw => {
  const envelope = offlineUploadV1.parse(raw);
  const result = (state: "rejected" | "retryable", code: "INVALID_INTENT" | "PERMISSION_REVOKED" | "UNAVAILABLE") => ({
   version: "offline-upload-result.v1", commandId: envelope.commandId, state, code, realExternalActions: 0,
  });
  // Contractor notes require their own request principal and route.
  if (envelope.body.version === "log-site-extra.v1") return result("rejected", "INVALID_INTENT");
  const response = await request(new URL("offline/uploads", url).href, {
   method: "POST", redirect: "error", cache: "no-store",
   headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
   body: JSON.stringify(envelope),
  });
  if (response.status === 401 || response.status === 403) return result("rejected", "PERMISSION_REVOKED");
  if (response.status === 400 || response.status === 422) {
   const parsed = offlineUploadResultV1.safeParse(await response.json().catch(() => null));
   return parsed.success && parsed.data.state === "rejected" ? parsed.data : result("rejected", "INVALID_INTENT");
  }
  if (response.status >= 500 && response.status !== 503) return result("retryable", "UNAVAILABLE");
  const reply: unknown = await response.json();
  const parsed = offlineUploadResultV1.safeParse(reply);
  const expectedState = ({ 200: "acknowledged", 409: "conflict", 503: "retryable" } as Record<number, string>)[response.status];
  return parsed.success && parsed.data.state === expectedState ? parsed.data : null;
 } };
}

const canonicalBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Canonical base64 of a chunk, as POST /native/captures expects in `bytesBase64` (EP-E1-E3 plan G1). */
export function encodeChunkBase64(bytes: Uint8Array) {
 let out = "";
 for (let i = 0; i < bytes.length; i += 3) {
  const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2];
  out += base64Alphabet[a >> 2]! + base64Alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]!
   + (b === undefined ? "=" : base64Alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)]!)
   + (c === undefined ? "=" : base64Alphabet[c & 63]!);
 }
 if (!canonicalBase64.test(out)) throw new Error("CHUNK_ENCODING_INVALID");
 return out;
}

/**
 * EP-E-a: the native evidence transport (POST /native/captures). Only a 200 answer is returned to the upload
 * driver; any other status throws, which the driver treats as an unknown outcome and keeps the same intent.
 * A refused or revoked session therefore leaves the capture queued and unsent, never rejected.
 */
export function localNativeCaptures(base: string, request: LocalRequest): NativeCaptureTransport {
 const url = localOrigin(base);
 return { transfer: async raw => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("CAPTURE_REQUEST_INVALID");
  const { bytes, ...rest } = raw as { bytes?: unknown };
  if (bytes !== undefined && !(bytes instanceof Uint8Array)) throw new Error("CAPTURE_REQUEST_INVALID");
  const body = bytes === undefined ? rest : { ...rest, bytesBase64: encodeChunkBase64(bytes) };
  const response = await request(new URL("native/captures", url).href, {
   method: "POST", redirect: "error", cache: "no-store",
   headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" }, body: JSON.stringify(body),
  });
  if (response.status !== 200) throw new Error("CAPTURE_STEP_UNANSWERED");
  return response.json();
 } };
}

/** EP-E-a: GET the extra a logged site note created. Anything but 200 throws, so the capture stays unbound. */
export function localSiteExtraLookup(base: string, request: LocalRequest): SiteExtraLookup {
 const url = localOrigin(base);
 return { resolve: async (rawJobId, rawCommandId) => {
  const jobId = z.guid().parse(rawJobId), commandId = z.guid().parse(rawCommandId);
  const response = await request(new URL(`contractor/jobs/${jobId}/site-extras/by-command/${commandId}`, url).href,
   { cache: "no-store", redirect: "error" });
  if (response.status !== 200) throw new Error("AUTHORIZED_READ_REFUSED");
  return response.json();
 } };
}
