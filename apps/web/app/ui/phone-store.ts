import { z } from "zod";
import { diaryInputV1, jobSourceIntakeReceiptV1 } from "@jobguard/core";
import { variationCommandV1, variationWorkspaceResponseV1 } from "@jobguard/api/variation-contracts";
import { JOB_SAVED_EVENT } from "./job-page-fetch";

// Only checked diary text, a new unpriced proposal, or a site photo. No generic request replay.
const photo = z.strictObject({ version: z.literal("site-photo.v1"), commandId: z.uuid(),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), capturedAt: z.iso.datetime() });
export const capture = z.union([diaryInputV1, variationCommandV1.options[0].extend({ price: z.null() }), photo]);
export type Capture = z.infer<typeof capture>;
const envelope = z.strictObject({ jobId: z.uuid(), command: capture });
const encoder = new TextEncoder();
const digest = (value: BufferSource) => crypto.subtle.digest("SHA-256", value);
const hex = (value: ArrayBuffer) => Array.from(new Uint8Array(value), n => n.toString(16).padStart(2, "0")).join("");

export async function phoneKey(session: string, tenant: string) {
  // Only the server can return this session binding after a reload. Never persist it with the ciphertext.
  const scope = JSON.stringify([session, tenant]);
  const prefix = hex(await digest(encoder.encode(scope)));
  const key = await crypto.subtle.importKey("raw", await digest(encoder.encode("phone-v1:" + scope)),
    "AES-GCM", false, ["encrypt", "decrypt"]);
  return { prefix, key };
}

export async function seal(key: CryptoKey, name: string, bytes: BufferSource) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(name) }, key, bytes);
  return { iv, data };
}
type Sealed = Awaited<ReturnType<typeof seal>>;
export function unseal(key: CryptoKey, name: string, record: Sealed) {
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: record.iv, additionalData: encoder.encode(name) }, key, record.data);
}

function openStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("complete-works-captures", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("items");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function transact<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openStore();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("items", mode);
      tx.onabort = () => reject(tx.error);
      const request = work(tx.objectStore("items"));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally { db.close(); }
}

/** A capture the job refused for good. It stays on the phone, unsent, until the builder removes it. */
export type Refused = { refused: string };
// Outside review (Neon, 35ed304b): only a lost connection, a sign-in to renew, a timeout, a busy server or a server
// fault can pass on a later try. Any other refusal is final, so the same send is never repeated.
export const sendAgain = (status: number) => status === 401 || status === 408 || status === 429 || status >= 500;
async function refusal(response: Response): Promise<false | Refused> {
  if (sendAgain(response.status)) return false;
  const body: unknown = await response.json().catch(() => null);
  const code = body !== null && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  // Outside review (Neon, e64ceb7c): the variations route answers a database outage with 400 DATABASE_UNAVAILABLE.
  // An "unavailable" code can pass on a later try, whatever its status.
  if (typeof code === "string" && code.endsWith("_UNAVAILABLE")) return false;
  return { refused: typeof code === "string" && /^[A-Z0-9_]{1,80}$/u.test(code) ? code : "HTTP_" + response.status };
}

// Coordinator (27 Dec): a fixed 30 s meant a photo slower than that to upload never arrived and was sent again from the
// start every 30 s. Allow 30 s plus 1 s per 32 KB (about 260 kbit/s), so the limit only ends a send that has stalled.
export const sendLimit = (bytes = 0) => 30000 + Math.ceil(bytes / 32768) * 1000;

/** true: saved to the job. false: try again later. Refused: the job will not take it. */
export async function deliver(session: string, jobId: string, command: Capture, bytes?: ArrayBuffer): Promise<boolean | Refused> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new DOMException("The send took too long.", "TimeoutError")), sendLimit(bytes?.byteLength));
  try { return await deliverWithin(stop.signal, session, jobId, command, bytes); }
  finally { clearTimeout(timer); }
}

async function deliverWithin(signal: AbortSignal, session: string, jobId: string, command: Capture, bytes?: ArrayBuffer): Promise<boolean | Refused> {
  const headers = { "x-jobguard-page-session": session };
  const path = "/api/jobs/" + z.uuid().parse(jobId);
  const input = capture.parse(command);
  if (input.version === "site-photo.v1") {
    if (!bytes) throw new Error("Missing photo");
    const response = await fetch(path + "/site-photo", { method: "POST", signal, body: bytes,
      headers: { ...headers, "content-type": input.contentType, "x-command-id": input.commandId,
        "x-captured-at": input.capturedAt, "x-photo-version": input.version } });
    if (!response.ok) return refusal(response);
    const result = await response.json();
    return result?.version === "site-photo-saved.v1" && result.jobId === jobId &&
      result.commandId === input.commandId && result.sha256 === hex(await digest(bytes));
  }
  const diary = input.version === "job-diary-input.v1";
  const response = await fetch(path + (diary ? "/diary" : "/variations"), { method: "POST", signal,
    headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(input) });
  if (!response.ok) return refusal(response);
  if (diary) {
    const receipt = jobSourceIntakeReceiptV1.parse(await response.json());
    return receipt.jobId === jobId && receipt.sourceKind === "diary" && receipt.record.commandId === input.commandId;
  }
  const view = variationWorkspaceResponseV1.parse(await response.json());
  return view.jobId === jobId && view.variations.some(item => item.id === input.proposalId);
}

export type PhoneStore = ReturnType<typeof phoneStore>;
/** A refused capture, opened so the builder can keep the photo or the words before removing it. */
export type HeldCapture = { name: string; jobId: string; code: string; kind: "photo" | "note" | "extra"; text?: string; photo?: Blob };
export const heldMessage = "The job did not take something kept on this phone. It is listed below.";
export const waiting = "Saved on this phone. It will send when you have signal.";
export const failed = "Could not save on this phone. Keep this page open and try again.";
export const sending = "Still sending. Keep this page open.";

export const PHOTO_EDGE = 1600;
export function fitWithin(width: number, height: number, edge = PHOTO_EDGE) {
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
/** Phone photos are often several megabytes, too slow for weak site signal. Keep at most 1600 px as a JPEG. A photo
 * the phone cannot redraw, or one that comes out no smaller, is kept as it is. */
export async function shrinkPhoto(file: File): Promise<File> {
  try {
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return file;
    const image = await createImageBitmap(file, { imageOrientation: "from-image" });
    try {
      if (Math.max(image.width, image.height) <= PHOTO_EDGE && file.size <= 1024 * 1024) return file;
      const size = fitWithin(image.width, image.height);
      const canvas = new OffscreenCanvas(size.width, size.height);
      const context = canvas.getContext("2d");
      if (!context) return file;
      context.fillStyle = "#fff";
      context.fillRect(0, 0, size.width, size.height);
      context.drawImage(image, 0, 0, size.width, size.height);
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
      return blob.size && blob.size < file.size ? new File([blob], "photo.jpg", { type: "image/jpeg" }) : file;
    } finally { image.close(); }
  } catch { return file; }
}

export function phoneStore(session: string, tenant: string, report: (message: string) => void, heldChanged: () => void = () => undefined) {
  const keys = phoneKey(session, tenant);
  // Serialize edits and the final draft-to-queue transaction, including asynchronous encryption.
  let tail = Promise.resolve();
  function ordered(work: () => Promise<void>) {
    const result = tail.then(work);
    tail = result.catch(() => report(failed));
    return result;
  }
  const remove = (name: string) => transact("readwrite", store => store.delete(name));
  async function flush() {
    const { prefix, key } = await keys;
    const start = prefix + ":send:";
    const names = await transact("readonly", store => store.getAllKeys(IDBKeyRange.bound(start, start + "\uffff")));
    let problem = "", sent = false, held = false;
    for (const id of names) {
      if (!navigator.onLine) { problem ||= waiting; break; }
      const name = String(id);
      try {
        const row = await transact("readonly", store => store.get(name));
        if (!row || row.refused) continue;
        const data = await unseal(key, name, row.body);
        const { jobId, command } = envelope.parse(JSON.parse(new TextDecoder().decode(data)));
        const bytes = row.photo ? await unseal(key, name + ":photo", row.photo) : undefined;
        const outcome = await deliver(session, jobId, command, bytes);
        if (typeof outcome === "object") {
          // Never deleted here: the phone may hold the only copy. The builder saves it, then removes it.
          await transact("readwrite", store => store.put({ ...row, refused: { code: outcome.refused, at: new Date().toISOString() } }, name));
          held = true;
          continue;
        }
        if (!outcome) {
          problem = "Still on this phone. Check your sign-in and the job before you try again.";
          continue;
        }
        await remove(name);
        sent = true;
        window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId, phoneCapture: command.version } }));
      } catch { problem ||= navigator.onLine ? sending : waiting; }
    }
    if (problem || sent || held) report(problem || (held ? heldMessage : "Saved to the job."));
    if (held) heldChanged();
  }
  let running: Promise<void> | undefined;
  let again = false;
  function send() {
    if (running) { again = true; return; }
    running = flush().catch(() => report(failed)).finally(() => {
      running = undefined;
      if (again) { again = false; send(); }
    });
  }
  return {
    send,
    async refused(): Promise<HeldCapture[]> {
      const { prefix, key } = await keys;
      const start = prefix + ":send:";
      const names = await transact("readonly", store => store.getAllKeys(IDBKeyRange.bound(start, start + "\uffff")));
      const items: HeldCapture[] = [];
      for (const id of names) {
        const name = String(id);
        const row = await transact("readonly", store => store.get(name));
        if (!row?.refused) continue;
        const { jobId, command } = envelope.parse(JSON.parse(new TextDecoder().decode(await unseal(key, name, row.body))));
        const code = String(row.refused.code);
        if (command.version === "site-photo.v1") {
          if (!row.photo) continue;
          items.push({ name, jobId, code, kind: "photo", photo: new Blob([await unseal(key, name + ":photo", row.photo)], { type: command.contentType }) });
        } else if (command.version === "job-diary-input.v1") items.push({ name, jobId, code, kind: "note", text: command.text });
        else items.push({ name, jobId, code, kind: "extra", text: command.description });
      }
      return items;
    },
    /** Only a refused capture can be removed, and only by the builder. */
    discard(name: string) {
      return ordered(async () => {
        const { prefix } = await keys;
        if (!name.startsWith(prefix + ":send:")) throw new Error("Not a capture on this phone");
        const row = await transact("readwrite", store => store.get(name));
        if (!row?.refused) throw new Error("Only a refused capture can be removed");
        await remove(name);
        heldChanged();
      });
    },
    async read(draft: string): Promise<unknown> {
      await tail;
      const { prefix, key } = await keys;
      const name = prefix + ":" + draft;
      const value = await transact("readonly", store => store.get(name));
      return value ? JSON.parse(new TextDecoder().decode(await unseal(key, name, value))) : null;
    },
    edit(draft: string, value: string | null) {
      return ordered(async () => {
        const { prefix, key } = await keys;
        const name = prefix + ":" + draft;
        if (!value) { await remove(name); return; }
        const record = await seal(key, name, encoder.encode(value));
        await transact("readwrite", store => store.put(record, name));
      });
    },
    queue(jobId: string, command: unknown, draft?: string, file?: File) {
      return ordered(async () => {
        const { prefix, key } = await keys;
        const item = envelope.parse({ jobId, command });
        const id = "proposalId" in item.command ? item.command.proposalId : item.command.commandId;
        const name = prefix + ":send:" + id;
        const body = await seal(key, name, encoder.encode(JSON.stringify(item)));
        const photo = file && await seal(key, name + ":photo", await file.arrayBuffer());
        await transact("readwrite", store => {
          if (draft) store.delete(prefix + ":" + draft);
          return store.add({ body, photo }, name);
        });
        report(navigator.onLine ? "Saved on this phone. Sending…" : waiting);
        send();
      });
    },
  };
}
