import { afterEach, expect, it, vi } from "vitest";
import { capture, deliver, heldMessage, phoneKey, phoneStore, seal, unseal } from "./phone-store";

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

// Outside review (Neon, 35ed304b): a refusal that can't change on a later try must stop the sends for good.
it("tries again only after a lost connection, sign-in, timeout, busy server or server fault", async () => {
  const command = capture.parse({ version: "job-diary-input.v1", commandId, text: "Paint dry", onSite: true, entryMode: "typed" });
  for (const status of [401, 408, 429, 500, 503]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ code: "ANY" }, { status })));
    expect(await deliver("bound", jobId, command)).toBe(false);
  }
  for (const [status, code] of [[400, "INVALID_JOB_SOURCE_INPUT"], [403, "SYNTHETIC_MODE_REQUIRED"], [404, "NOT_FOUND"], [409, "JOB_NOT_LIVE"], [422, "INVALID_PHOTO"]] as const) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ code }, { status })));
    expect(await deliver("bound", jobId, command)).toEqual({ refused: code });
  }
  for (const code of ["DATABASE_UNAVAILABLE", "PHOTO_UNAVAILABLE"]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ code }, { status: 400 })));
    expect(await deliver("bound", jobId, command)).toBe(false);
  }
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("<html>", { status: 409 })));
  expect(await deliver("bound", jobId, command)).toEqual({ refused: "HTTP_409" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ code: "<b>not a code</b>" }, { status: 409 })));
  expect(await deliver("bound", jobId, command)).toEqual({ refused: "HTTP_409" });
});

/** Just enough IndexedDB for the phone store: one database, one object store, string keys. */
function memoryIndexedDb() {
  const rows = new Map<string, unknown>();
  const later = (work: () => void) => setTimeout(work, 0);
  const request = <T,>(result: T) => ({ result }) as { result: T };
  const store = {
    get: (name: string) => request(rows.get(name)),
    put: (value: unknown, name: string) => { rows.set(name, value); return request(name); },
    add: (value: unknown, name: string) => { if (rows.has(name)) throw new Error("ConstraintError"); rows.set(name, value); return request(name); },
    delete: (name: string) => { rows.delete(name); return request(undefined); },
    getAllKeys: (range: { lower: string; upper: string }) => request([...rows.keys()].filter(k => k >= range.lower && k <= range.upper).sort()),
  };
  const db = { close() {}, transaction() {
    const tx: { oncomplete?: () => void; onabort?: () => void; error: null; objectStore: () => typeof store } = { error: null, objectStore: () => store };
    later(() => tx.oncomplete?.());
    return tx;
  } };
  vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
  vi.stubGlobal("indexedDB", { open() {
    const opened: { result: typeof db; onsuccess?: () => void; onupgradeneeded?: () => void; onerror?: () => void } = { result: db };
    later(() => opened.onsuccess?.());
    return opened;
  } });
  return rows;
}
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

it("a refused capture stops sending, stays on the phone with its words, and only the builder removes it", async () => {
  const rows = memoryIndexedDb();
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("window", { dispatchEvent: () => true });
  const send = vi.fn(async () => Response.json({ code: "JOB_NOT_LIVE" }, { status: 409 }));
  vi.stubGlobal("fetch", send);
  const reports: string[] = [];
  const heldChanged = vi.fn();
  const store = phoneStore("bound", "firm", message => reports.push(message), heldChanged);
  await store.queue(jobId, { version: "job-diary-input.v1", commandId, text: "Paint dry", onSite: true, entryMode: "typed" });
  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  expect(reports.at(-1)).toBe(heldMessage);
  expect(heldChanged).toHaveBeenCalledTimes(1);
  // The 30-second timer, focus and Try again all call send. None of them sends the refused note again.
  store.send(); await settle(); store.send(); await settle();
  expect(send).toHaveBeenCalledTimes(1);
  const [held] = await store.refused();
  expect(held).toMatchObject({ jobId, code: "JOB_NOT_LIVE", kind: "note", text: "Paint dry" });
  expect(rows.size).toBe(1);
  await store.discard(held!.name);
  expect(rows.size).toBe(0);
  expect(await store.refused()).toEqual([]);
});

it("a capture that may still go through stays queued and is never offered for removal", async () => {
  memoryIndexedDb();
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("window", { dispatchEvent: () => true });
  const send = vi.fn(async () => Response.json({ code: "BUSY" }, { status: 503 }));
  vi.stubGlobal("fetch", send);
  const reports: string[] = [];
  const store = phoneStore("bound", "firm", message => reports.push(message));
  await store.queue(jobId, { version: "job-diary-input.v1", commandId, text: "Paint dry", onSite: true, entryMode: "typed" });
  await settle();
  store.send(); await settle();
  expect(send).toHaveBeenCalledTimes(2);
  expect(reports.at(-1)).toMatch(/^Still on this phone/u);
  expect(await store.refused()).toEqual([]);
  const name = (await phoneKey("bound", "firm")).prefix + ":send:" + commandId;
  await expect(store.discard(name)).rejects.toThrow("Only a refused capture");
});
