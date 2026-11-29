"use client";

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CREW_PATH, crewScopeHeader } from "../../lib/crew-request";
import { Note } from "../designed-ui";
import "./crew.css";

// V2-C3C-UI: the signed-in firm's crew records on the crew screen and in the work plan.
export type CrewContact = { crewId: string; revision: number; displayName: string; trade: string; phone: string; email: string | null };
// complete: a full read of the signed-in firm's crew has landed. Until then the list holds at most the
// contacts saved since the read started, and the picker stays disabled.
type CrewState = { crew?: CrewContact[]; failed: boolean; complete: boolean };

const byName = (a: CrewContact, b: CrewContact) => a.displayName.localeCompare(b.displayName) || a.crewId.localeCompare(b.crewId);

const empty: CrewState = { failed: false, complete: false };

// The newest revision of each contact, so a read that started before a save never drops or undoes it.
function merged(current: CrewContact[] | undefined, incoming: CrewContact[]) {
  const rows = new Map((current ?? []).map(row => [row.crewId, row]));
  for (const row of incoming) if ((rows.get(row.crewId)?.revision ?? 0) <= row.revision) rows.set(row.crewId, row);
  return [...rows.values()].sort(byName);
}

/** Contacts and in-flight work belong to one mounted screen and its practice session. */
export function createCrewStore(scope: string) {
  let lifetime = new AbortController();
  let state = empty;
  let loading: Promise<void> | null = null;
  let savedSince: CrewContact[] = [];
  const listeners = new Set<() => void>();
  const headers = { [crewScopeHeader]: scope };

  function publish(next: CrewState) {
    state = next;
    listeners.forEach(listener => listener());
  }

  function load() {
    if (loading) return loading;
    const { signal } = lifetime;
    publish({ ...empty, ...(savedSince.length && { crew: savedSince }) });
    loading = fetch(CREW_PATH, { cache: "no-store", headers, signal })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status));
        const { crew } = await response.json() as { crew: CrewContact[] };
        if (signal.aborted) return;
        const fullList = merged(crew, savedSince);
        savedSince = [];
        publish({ crew: fullList, failed: false, complete: true });
      })
      .catch(() => { if (!signal.aborted) publish({ ...state, failed: true }); })
      .finally(() => { if (!signal.aborted) loading = null; });
    return loading;
  }

  function saved(contact: CrewContact) {
    if (!state.complete) savedSince = merged(savedSince, [contact]);
    publish({ ...state, crew: merged(state.crew, [contact]) });
  }

  return {
    load,
    ensureLoaded: () => { if (!state.complete && !state.failed) void load(); },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => state,
    async save(draft: CrewDraft, pending: PendingCrew) {
      const { signal } = lifetime;
      const contact = await saveCrew(draft, pending, { headers, signal });
      if (signal.aborted) return;
      saved(contact);
      return contact;
    },
    close() {
      lifetime.abort();
      lifetime = new AbortController();
      state = empty;
      loading = null;
      savedSince = [];
    },
  };
}

export const CrewStoreContext = createContext<ReturnType<typeof createCrewStore> | null>(null);

export function CrewWorkspace({ scope, children }: { scope: string; children: ReactNode }) {
  const [store] = useState(() => createCrewStore(scope));
  useEffect(() => () => store.close(), [store]);
  return <CrewStoreContext.Provider value={store}>{children}</CrewStoreContext.Provider>;
}

function useCrewStore() {
  const store = useContext(CrewStoreContext);
  if (!store) throw new Error("Crew workspace is missing");
  return store;
}

export function useCrewContacts() {
  const store = useCrewStore();
  const current = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useEffect(store.ensureLoaded, [store]);
  return { ...current, load: store.load };
}

// The CHECK on app.v2_crew_contact (and crew-contact.v1) refuses a real-looking phone or email.
export const crewRefusals: Record<string, string> = {
  CREW_CONTACT_INVALID: "Check the details. The phone must be a made-up practice number, such as 07700 900123, " +
    "01632 960123 or 020 7946 0123, and an email must end in .invalid. Nothing was saved.",
  CREW_CONTACT_VERSION_CONFLICT: "Your crew list changed in another window. Reload the page and try again. Nothing was saved.",
  CREW_CONTACT_COMMAND_CONFLICT: "Your crew list changed in another window. Reload the page and try again. Nothing was saved.",
  FORBIDDEN: "Only the signed-in builder can add crew. Reload the page and check you are signed in. Nothing was saved.",
  UNAUTHENTICATED: "You are signed out. Sign in again to add crew. Nothing was saved.",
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
type PendingCrew = { current: { payload: string; commandId: string; crewId: string } | null };

/** Posts one new crew record. A retry of the same details keeps its commandId, so it replays, not duplicates. */
async function saveCrew(draft: CrewDraft, pending: PendingCrew, { headers, signal }: {
  headers: Record<string, string>; signal: AbortSignal;
}) {
  const payload = JSON.stringify(draft);
  if (pending.current?.payload !== payload) pending.current = { payload, commandId: crypto.randomUUID(), crewId: crypto.randomUUID() };
  const response = await fetch(CREW_PATH, { method: "POST", cache: "no-store", signal, headers: { ...headers, "content-type": "application/json" },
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
  ["email", "Email (optional, ends in .invalid)", "email", "jordan@crew.example.invalid"],
];

/** The add panel owns its validation. */
export function CrewAddForm({ onSaved, onCancel }: { onSaved?: (contact: CrewContact) => void; onCancel?: () => void }) {
  const { save } = useCrewStore();
  const [draft, setDraft] = useState<CrewDraft>(blank);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef<PendingCrew["current"]>(null);
  const ready = draft.displayName.trim() && draft.trade.trim() && draft.phone.trim();

  async function add() {
    if (!ready || busy) return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const contact = await save(draft, pending);
      if (!contact) return;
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
      <input type={type} value={draft[key]} disabled={busy} maxLength={key === "email" ? 200 : 100}
        required={key !== "email"} placeholder={example} autoComplete="off"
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
