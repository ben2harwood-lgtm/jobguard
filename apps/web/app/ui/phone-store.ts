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

export async function deliver(session: string, jobId: string, command: Capture, bytes?: ArrayBuffer) {
  const headers = { "x-jobguard-page-session": session };
  const path = "/api/jobs/" + z.uuid().parse(jobId);
  const input = capture.parse(command);
  const signal = AbortSignal.timeout(30000);
  if (input.version === "site-photo.v1") {
    if (!bytes) throw new Error("Missing photo");
    const response = await fetch(path + "/site-photo", { method: "POST", signal, body: bytes,
      headers: { ...headers, "content-type": input.contentType, "x-command-id": input.commandId,
        "x-captured-at": input.capturedAt, "x-photo-version": input.version } });
    if (!response.ok) return false;
    const result = await response.json();
    return result?.version === "site-photo-saved.v1" && result.jobId === jobId &&
      result.commandId === input.commandId && result.sha256 === hex(await digest(bytes));
  }
  const diary = input.version === "job-diary-input.v1";
  const response = await fetch(path + (diary ? "/diary" : "/variations"), { method: "POST", signal,
    headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(input) });
  if (!response.ok) return false;
  if (diary) {
    const receipt = jobSourceIntakeReceiptV1.parse(await response.json());
    return receipt.jobId === jobId && receipt.sourceKind === "diary" && receipt.record.commandId === input.commandId;
  }
  const view = variationWorkspaceResponseV1.parse(await response.json());
  return view.jobId === jobId && view.variations.some(item => item.id === input.proposalId);
}

export type PhoneStore = ReturnType<typeof phoneStore>;
export const waiting = "Saved on this phone. It will send when you have signal.";
export const failed = "Could not save on this phone. Keep this page open and try again.";

export function phoneStore(session: string, tenant: string, report: (message: string) => void) {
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
    let problem = "", sent = false;
    for (const id of names) {
      if (!navigator.onLine) { problem ||= waiting; break; }
      const name = String(id);
      try {
        const row = await transact("readonly", store => store.get(name));
        if (!row) continue;
        const data = await unseal(key, name, row.body);
        const { jobId, command } = envelope.parse(JSON.parse(new TextDecoder().decode(data)));
        const bytes = row.photo ? await unseal(key, name + ":photo", row.photo) : undefined;
        if (!await deliver(session, jobId, command, bytes)) {
          problem = "Still on this phone. Check your sign-in and the job before you try again.";
          continue;
        }
        await remove(name);
        sent = true;
        window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId, phoneCapture: command.version } }));
      } catch { problem ||= waiting; }
    }
    if (problem || sent) report(problem || "Saved to the job.");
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
