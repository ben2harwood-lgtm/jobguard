"use client";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { failed, heldMessage, phoneStore, shrinkPhoto, type HeldCapture, type PhoneStore } from "./phone-store";

const Phone = createContext<PhoneStore | null>(null);
export const usePhone = () => useContext(Phone);

// The layout opens phone capture only where the server takes it (lib/phone-capture-open.ts). Shell reads this.
const CaptureOpen = createContext(false);
export function PhoneCaptureRoute({ children }: { children: ReactNode }) {
  return <CaptureOpen.Provider value>{children}</CaptureOpen.Provider>;
}
export const usePhoneCaptureOpen = () => useContext(CaptureOpen);

const HELD_REASONS: Record<string, string> = {
  INVALID_PHOTO: "The photo could not be read. Try another photo.",
  INVALID_SIZE: "The photo was empty or too big.",
  JOB_NOT_LIVE: "The job is not live.",
  JOB_WORK_CLOSED: "Work on the job is closed.",
  POST_LOCK_WORK_REQUIRES_LINKED_JOB: "The job's final account is locked.",
  SESSION_CHANGED: "You signed in again since it was kept.",
  NOT_FOUND: "This job can't take it from this phone.",
  SYNTHETIC_MODE_REQUIRED: "This job can't take it from this phone.",
};
/** Plain words for why a job did not take a capture. */
export const heldReason = (code: string) => HELD_REASONS[code] ?? "The job did not take it.";
const HELD_LABELS = { photo: "A job photo", note: "A diary note", extra: "An extra" } as const;

function Held({ item, store }: { item: HeldCapture; store: PhoneStore }) {
  const [sure, setSure] = useState(false);
  const [notice, setNotice] = useState("");
  const [href, setHref] = useState("");
  useEffect(() => {
    if (!item.photo) return;
    const url = URL.createObjectURL(item.photo);
    setHref(url);
    return () => URL.revokeObjectURL(url);
  }, [item.photo]);
  const extension = item.photo?.type.split("/")[1] ?? "jpg";
  return <li data-testid="phone-held">
    <p><strong>{HELD_LABELS[item.kind]}</strong> was not saved to the job. {heldReason(item.code)} Keep a copy, then remove it from this phone.</p>
    {item.text !== undefined && <p style={{ whiteSpace: "pre-wrap" }}>{item.text}</p>}
    {item.photo
      ? <a className="btn" style={{ minHeight: 48 }} href={href || undefined} download={"job-photo." + extension}>Save the photo</a>
      : <button type="button" className="btn" style={{ minHeight: 48 }} onClick={() => {
          navigator.clipboard.writeText(item.text ?? "").then(() => setNotice("Copied."), () => setNotice("Copy did not work. Select the words above and copy them yourself."));
        }}>Copy the words</button>}
    {sure
      ? <button type="button" className="btn" style={{ minHeight: 48 }} onClick={() => { store.discard(item.name).catch(() => setNotice(failed)); }}>Remove it for good</button>
      : <button type="button" className="btn" style={{ minHeight: 48 }} onClick={() => setSure(true)}>Remove from this phone</button>}
    {notice && <p role="status">{notice}</p>}
  </li>;
}

export function PhoneProvider({ session, tenant, children }: { session: string; tenant: string; children: ReactNode }) {
  const [message, setMessage] = useState("");
  const [store, setStore] = useState<PhoneStore | null>(null);
  const [held, setHeld] = useState<HeldCapture[]>([]);
  useEffect(() => {
    let live = true;
    const list = () => { current.refused().then(items => { if (live) setHeld(items); }, () => undefined); };
    const current = phoneStore(session, tenant, setMessage, list);
    setStore(current);
    list();
    current.send();
    window.addEventListener("online", current.send);
    window.addEventListener("focus", current.send);
    const timer = window.setInterval(() => { if (navigator.onLine) current.send(); }, 30000);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener("online", current.send);
      window.removeEventListener("focus", current.send);
    };
  }, [session, tenant]);
  return <Phone.Provider value={store}>
    {message && (message !== heldMessage || held.length > 0) && <p className="note" role="status" data-testid="phone-status"
      style={{ position: "sticky", top: 0, zIndex: 5, background: "#f2f7fa", padding: 12 }}>{message}
      {message.startsWith("Still") && <button className="btn" style={{ minHeight: 48 }} onClick={store?.send}>Try again</button>}
    </p>}
    {store && held.length > 0 && <section className="card card-body" aria-label="Not saved to the job">
      <h2>Not saved to the job</h2>
      <ul>{held.map(item => <Held key={item.name} item={item} store={store}/>)}</ul>
    </section>}
    {children}
  </Phone.Provider>;
}

export const noteDraft = z.strictObject({ text: z.string().max(8000), mode: z.enum(["typed","dictated_text"]), onSite: z.boolean() });
export const extraDraft = z.strictObject({ description: z.string(), link: z.enum(["new","existing"]),
  said: z.strictObject({ text: z.string(), raw: z.string() }).nullable() });

/** An unfinished edit is restored for review only. Only the form's own Save queues it. */
export function usePhoneDraft<T>(store: PhoneStore | null, name: string, schema: z.ZodType<T>, value: T | null,
  restore: (draft: T) => void) {
  const [ready, setReady] = useState("");
  // Outside review (Neon, fa34a1dc): a draft that can't be read must not hold the form disabled. The form opens as it
  // was, and nothing is written over the unread draft.
  const [unreadable, setUnreadable] = useState("");
  const [notice, setNotice] = useState("");
  const edits = useRef(0);
  const previous = useRef<string | null>(null);
  const text = value && JSON.stringify(value);
  useEffect(() => {
    if (!store) return;
    let current = true;
    store.read(name).then(saved => {
      if (!current) return;
      previous.current = saved ? JSON.stringify(schema.parse(saved)) : null;
      if (saved) restore(schema.parse(saved));
      setReady(name);
    }).catch(() => { if (current) { setNotice(failed); setUnreadable(name); } });
    return () => { current = false; };
  }, [store, name, schema]);
  useEffect(() => {
    if (!store || ready !== name || previous.current === text) return;
    previous.current = text;
    const edit = ++edits.current;
    setNotice("");
    store.edit(name, text).then(() => {
      if (edit === edits.current && text) setNotice("Draft saved on this phone.");
    }).catch(() => { if (edit === edits.current) setNotice(failed); });
  }, [store, name, ready, text]);
  // A Save queues with the draft's name, which clears it; an unread draft keeps its place instead.
  return { notice, loading: !!store && name !== ready && name !== unreadable, name: name === unreadable ? undefined : name };
}

export function SitePhoto({ jobId }: { jobId: string }) {
  const store = usePhone();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  if (!store) return null;
  async function save(file: File) {
    if (!store) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || !file.size || file.size > 20 * 1024 * 1024) {
      setNotice("Choose a JPG, PNG or WebP photo up to 20 MB.");
      return;
    }
    setBusy(true);
    setNotice("");
    try {
      const photo = await shrinkPhoto(file);
      await store.queue(jobId, { version: "site-photo.v1", commandId: crypto.randomUUID(),
        capturedAt: new Date().toISOString(), contentType: photo.type }, undefined, photo);
      setNotice("Photo saved on this phone.");
    } catch { setNotice(failed); }
    finally { setBusy(false); }
  }
  return <section className="card card-body" aria-label="Job photo">
    <h2>Job photo</h2><p>Only use a made-up photo for practice.</p>
    <input hidden ref={picker} type="file" aria-label="Job photo" accept="image/jpeg,image/png,image/webp"
      onChange={event => { const file = event.target.files?.[0]; if (file) void save(file); event.target.value = ""; }}/>
    {notice && <p role="status">{notice}</p>}
    <button type="button" className="btn primary wide" style={{ minHeight: 48 }} disabled={busy}
      onClick={() => picker.current?.click()}>{busy ? "Saving…" : "Add a photo"}</button>
  </section>;
}
