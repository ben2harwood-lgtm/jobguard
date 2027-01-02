"use client";

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Note } from "../designed-ui";
import { usePageSession } from "../page-session-context";
import "./crew.css";

// V2-C3C-UI: the signed-in firm's crew records, shared by the "Your crew" screen and the work plan's
// assignee picker, so a contact added in one shows in the other at once. Client code keeps server packages out.
export type CrewContact = { crewId: string; revision: number; displayName: string; trade: string; phone: string; email: string | null };
// complete: a full read of the signed-in firm's crew has landed. Until then the list holds at most the
// contacts saved since the read started, and the picker stays disabled.
// DF-3: a crew record's working days (1 = Monday) and days off. A crew record with none set is never away.
export type CrewAvailability = { crewId: string; revision: number; workingDays: number[]; daysOff: string[] };
type CrewState = { crew?: CrewContact[]; availability?: CrewAvailability[]; failed: boolean; complete: boolean };

export const CREW_PATH = "/api/v2-backend/crew";
const PAGE_SESSION = "x-jobguard-page-session";
const byName = (a: CrewContact, b: CrewContact) => a.displayName.localeCompare(b.displayName) || a.crewId.localeCompare(b.crewId);

// Desktop Codex P1s (1b35f053b, 04c7fa275): the list belongs to whoever is signed in when it is read, and another
// tab can sign into a different firm. So nothing is kept in the module: each screen (the "Your crew" page, one job's
// work plan) owns a CrewStore through <CrewProvider>, created when it mounts and dropped when it unmounts. A new
// screen always reads afresh, and a reply that lands after its screen has gone, or after a newer read, is thrown away.
export class CrewStore {
  private state: CrewState = { failed: false, complete: false };
  private loading: Promise<void> | null = null;
  private generation = 0;
  // Contacts saved since the current read started, so the read can't drop them.
  private savedSince: CrewContact[] = [];
  private availabilitySince: CrewAvailability[] = [];
  private readonly listeners = new Set<() => void>();
  // Outside review P1: false once this store's screen has gone, so a save that lands later shows nowhere.
  private live = true;
  // CREW-PS: the session this screen was loaded under, when its page knows it. Every read and save sends it, so after
  // a sign-in to another firm in a second tab the server refuses this screen (409 SESSION_CHANGED) instead of acting.
  constructor(private readonly request: typeof fetch = (input, init) => fetch(input, init), readonly pageSession?: string) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.state;
  private publish(next: CrewState) {
    this.state = next;
    this.listeners.forEach(listener => listener());
  }

  /** Reads this screen's crew afresh, replacing any earlier list. Callers at the same moment share one read. */
  load() {
    if (this.loading) return this.loading;
    const mine = ++this.generation;
    this.savedSince = [];
    this.availabilitySince = [];
    this.publish({ failed: false, complete: false });
    // Outside review P1: a screen that doesn't know its page's session reads nothing; the route refuses it anyway.
    if (!this.pageSession) {
      this.publish({ failed: true, complete: false });
      return Promise.resolve();
    }
    this.loading = this.request(CREW_PATH, { cache: "no-store", headers: { [PAGE_SESSION]: this.pageSession } })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status));
        const { crew, availability } = await response.json() as { crew: CrewContact[]; availability?: CrewAvailability[] };
        if (mine === this.generation) {
          this.publish({ crew: merged(crew, this.savedSince), failed: false, complete: true,
            availability: newest(availability ?? [], this.availabilitySince) });
        }
      })
      .catch(() => { if (mine === this.generation) this.publish({ ...this.state, failed: true, complete: false }); })
      .finally(() => { if (mine === this.generation) this.loading = null; });
    return this.loading;
  }

  /** The first reader on this screen starts the read; later readers share it. */
  ensureLoaded() {
    if (!this.loading && !this.state.complete && !this.state.failed) void this.load();
  }

  /** Whether this store's screen is still showing. */
  get active() { return this.live; }

  /** A saved contact joins this screen's list straight away, so its picker shows it without a reload. */
  saved(contact: CrewContact) {
    if (!this.live) return;
    if (!this.state.complete) this.savedSince = merged(this.savedSince, [contact]);
    this.publish({ ...this.state, crew: merged(this.state.crew, [contact]) });
  }

  /** DF-3: saved availability (or the import's working days) shows at once, like a saved contact. */
  availabilitySaved(rows: CrewAvailability[]) {
    if (!this.live) return;
    if (!this.state.complete) this.availabilitySince = newest(this.availabilitySince, rows);
    this.publish({ ...this.state, availability: newest(this.state.availability ?? [], rows) });
  }

  /** The screen is showing (again: React's development double mount drops and re-adds it). */
  attach() { this.live = true; }

  /** The screen has gone: no reply that is still in flight may land, and no save is shown or announced. */
  invalidate() {
    this.live = false;
    this.generation += 1;
    this.loading = null;
  }
}

export const CrewContext = createContext<CrewStore | null>(null);

/** CW-16: a crew member added anywhere on the screen joins every crew list on it (the plan's picker, On site today). */
export const CREW_SAVED_EVENT = "crew-saved";
const isContact = (value: unknown): value is CrewContact => {
  const row = value as CrewContact | null;
  return typeof row?.crewId === "string" && Number.isInteger(row.revision) && typeof row.displayName === "string"
    && typeof row.trade === "string" && typeof row.phone === "string" && (row.email === null || typeof row.email === "string");
};

// Outside review P1: the event names the page session the contact was saved under. A screen takes it only when that is
// exactly its own session and it is still showing, so a save that lands after a switch to another firm shows nowhere.
type CrewSaved = { pageSession: string; contact: CrewContact };
export const crewSavedEvent = (pageSession: string, contact: CrewContact) =>
  new CustomEvent<CrewSaved>(CREW_SAVED_EVENT, { detail: { pageSession, contact } });

/** Only a well-formed contact saved under this screen's own page session joins the list; anything else is ignored. */
export const crewSavedHandler = (store: CrewStore) => (event: Event) => {
  const detail = (event as CustomEvent).detail as Partial<CrewSaved> | null | undefined;
  if (!store.active || !store.pageSession || typeof detail?.pageSession !== "string") return;
  if (detail.pageSession === store.pageSession && isContact(detail.contact)) store.saved(detail.contact);
};

/** After a save lands: shows it on its screen and tells the rest of that screen, but only if the screen that saved it
 *  is still showing under the session the save was sent with. Returns whether it was shown. */
export function finishCrewSave(store: CrewStore, sentWith: string, contact: CrewContact) {
  if (!store.active || !sentWith || store.pageSession !== sentWith) return false;
  store.saved(contact);
  window.dispatchEvent(crewSavedEvent(sentWith, contact));
  return true;
}

/** One crew list for one screen, read when the screen first needs it. */
export function CrewProvider({ children, pageSession }: { children: ReactNode; pageSession?: string | undefined }) {
  // The job plan's picker and "Add a crew member" take the page's own session from the Shell they sit in.
  const fromPage = usePageSession();
  const binding = pageSession ?? fromPage;
  // Outside review P2: a new binding is a new screen. The key drops the old store, its contacts and any half-typed
  // form together, so nothing carries over to another firm.
  return <BoundCrewProvider key={binding ?? ""} pageSession={binding}>{children}</BoundCrewProvider>;
}

function BoundCrewProvider({ children, pageSession }: { children: ReactNode; pageSession: string | undefined }) {
  const [store] = useState(() => new CrewStore(undefined, pageSession));
  useEffect(() => {
    store.attach();
    return () => store.invalidate();
  }, [store]);
  useEffect(() => {
    const added = crewSavedHandler(store);
    window.addEventListener(CREW_SAVED_EVENT, added);
    return () => window.removeEventListener(CREW_SAVED_EVENT, added);
  }, [store]);
  return <CrewContext.Provider value={store}>{children}</CrewContext.Provider>;
}

function useCrewStore() {
  const store = useContext(CrewContext);
  if (!store) throw new Error("CrewProvider missing");
  return store;
}

export function useCrewContacts() {
  const store = useCrewStore();
  const current = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useEffect(() => { store.ensureLoaded(); }, [store]);
  return { ...current, store, pageSession: store.pageSession, reload: () => void store.load(), saved: (contact: CrewContact) => store.saved(contact),
    availabilitySaved: (rows: CrewAvailability[]) => store.availabilitySaved(rows) };
}

// The newest revision of each contact, so a read that started before a save never drops or undoes it.
function merged(current: CrewContact[] | undefined, incoming: CrewContact[]) {
  const rows = new Map((current ?? []).map(row => [row.crewId, row]));
  for (const row of incoming) if ((rows.get(row.crewId)?.revision ?? 0) <= row.revision) rows.set(row.crewId, row);
  return [...rows.values()].sort(byName);
}

function newest(current: CrewAvailability[], incoming: CrewAvailability[]) {
  const rows = new Map(current.map(row => [row.crewId, row]));
  for (const row of incoming) if ((rows.get(row.crewId)?.revision ?? 0) <= row.revision) rows.set(row.crewId, row);
  return [...rows.values()];
}

/** DF-3, the client copy of crewAway: why someone is away on a YYYY-MM-DD day, or null. None set is never away. */
export function awayOn(availability: Pick<CrewAvailability, "workingDays" | "daysOff"> | null | undefined, day: string) {
  if (!availability || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return null;
  if (availability.daysOff.includes(day)) return "day_off" as const;
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
  return availability.workingDays.includes(weekday) ? null : "not_working_day" as const;
}

// The CHECK on app.v2_crew_contact (and crew-contact.v1) refuses a real-looking phone or email.
export const crewRefusals: Record<string, string> = {
  CREW_CONTACT_INVALID: "Check the details. The phone must be a made-up practice number, such as 07700 900123, " +
    "01632 960123 or 020 7946 0123, and an email must end in .invalid. Nothing was saved.",
  CREW_CONTACT_VERSION_CONFLICT: "Your crew list changed in another window. Reload the page and try again. Nothing was saved.",
  CREW_CONTACT_COMMAND_CONFLICT: "Your crew list changed in another window. Reload the page and try again. Nothing was saved.",
  FORBIDDEN: "Only the signed-in builder can add crew. Reload the page and check you are signed in. Nothing was saved.",
  UNAUTHENTICATED: "You are signed out. Sign in again to add crew. Nothing was saved.",
  SESSION_CHANGED: "You signed in to a different account in another tab. Nothing was saved. Reload this page to add crew to that account.",
};
export const crewRefusal = (code: string | undefined) =>
  (code && crewRefusals[code]) || "The crew member could not be saved. Check your connection and try again.";

export type CrewDraft = { displayName: string; trade: string; phone: string; email: string };
export function crewCommand(draft: CrewDraft, ids: { commandId: string; crewId: string }) {
  const email = draft.email.trim();
  return { version: "crew-contact.v1", commandId: ids.commandId, crewId: ids.crewId, expectedRevision: 0,
    displayName: draft.displayName.trim(), trade: draft.trade.trim(), phone: draft.phone.trim(), email: email || null } as const;
}

export class CrewSaveError extends Error {}

/** Posts one new crew record. A retry of the same details keeps its commandId, so it replays, not duplicates. */
export async function saveCrew(draft: CrewDraft, pending: { current: { payload: string; commandId: string; crewId: string } | null },
  pageSession?: string) {
  // Outside review P1: never save without the page's session; the route refuses that too.
  if (!pageSession) throw new CrewSaveError("SESSION_CHANGED");
  const payload = JSON.stringify(draft);
  if (pending.current?.payload !== payload) pending.current = { payload, commandId: crypto.randomUUID(), crewId: crypto.randomUUID() };
  const response = await fetch(CREW_PATH, { method: "POST", cache: "no-store",
    headers: { "content-type": "application/json", [PAGE_SESSION]: pageSession },
    body: JSON.stringify(crewCommand(draft, pending.current)) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new CrewSaveError(data.code);
  pending.current = null;
  return data as CrewContact;
}

const blank: CrewDraft = { displayName: "", trade: "", phone: "", email: "" };
const fields: [keyof CrewDraft, string, string, string][] = [
  ["displayName", "Name", "text", "Jordan Fictional"],
  ["trade", "Trade", "text", "Electrician"],
  ["phone", "Phone (made-up practice number)", "tel", "07700 900123"],
  // Plain text with an email keyboard: a browser email check would block the enclosing task form's Save (pre-review P2).
  ["email", "Email (optional, ends in .invalid)", "text", "jordan@crew.example.invalid"],
];

/** The add form. It is not a <form>, so it can sit inside the work plan's task form. */
export function CrewAddForm({ onSaved, onCancel }: { onSaved?: (contact: CrewContact) => void; onCancel?: () => void }) {
  const [draft, setDraft] = useState<CrewDraft>(blank);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef<{ payload: string; commandId: string; crewId: string } | null>(null);
  const { store, pageSession } = useCrewContacts();
  const ready = draft.displayName.trim() && draft.trade.trim() && draft.phone.trim();

  async function add() {
    if (!ready || busy) return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const sentWith = pageSession;
      const contact = await saveCrew(draft, pending, sentWith);
      // Outside review P1: a reply that lands after this screen has gone (a switch to another firm) shows nowhere.
      if (!sentWith || !finishCrewSave(store, sentWith, contact)) return;
      setDraft(blank);
      setNotice(`${contact.displayName} added to your crew.`);
      onSaved?.(contact);
    } catch (error) {
      setProblem(crewRefusal(error instanceof CrewSaveError ? error.message : undefined));
    } finally {
      setBusy(false);
    }
  }

  return <div className="crew-panel form" role="group" aria-label="Add a crew member">
    {fields.map(([key, label, type, example]) => <label key={key}>{label}
      <input type={type} inputMode={key === "email" ? "email" : key === "phone" ? "tel" : undefined} value={draft[key]} disabled={busy} maxLength={key === "email" ? 200 : 100}
        aria-required={key !== "email"} placeholder={example} autoComplete="off"
        onChange={event => { const value = event.currentTarget.value; setDraft(current => ({ ...current, [key]: value })); }}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void add(); } }}/>
    </label>)}
    {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
    {notice && <p role="status">{notice}</p>}
    <div className="form-actions">
      {onCancel && <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>}
      <button type="button" className="btn primary" disabled={busy || !ready} onClick={() => void add()}>
        {busy ? "Adding…" : "Add to crew"}</button>
    </div>
  </div>;
}
