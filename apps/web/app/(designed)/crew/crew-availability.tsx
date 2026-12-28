"use client";

import { useRef, useState } from "react";
import { UndoBar, useUndo } from "../../ui/undo";
import { Note, shortDate } from "../designed-ui";
import { useCrewContacts, type CrewAvailability, type CrewContact } from "./crew-contacts";

// V2-DF-3: one crew record's working days and days off. Saving sends the whole availability as the next revision.
export const AVAILABILITY_PATH = "/api/v2-backend/crew/availability";
export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export type AvailabilityDraft = { workingDays: number[]; daysOff: string[] };

/** The draft with a picked date added to its days off (sorted, once). A blank or unreadable date changes nothing. */
export function withPendingDayOff(draft: AvailabilityDraft, dayOff: string): AvailabilityDraft {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(dayOff) || draft.daysOff.includes(dayOff)) return draft;
  return { ...draft, daysOff: [...draft.daysOff, dayOff].sort() };
}

export const availabilityRefusals: Record<string, string> = {
  CREW_AVAILABILITY_INVALID: "Check the days. A day off must be a real date, and each one only once. Nothing was saved.",
  CREW_AVAILABILITY_VERSION_CONFLICT: "Their days changed in another window. Reload the page and try again. Nothing was saved.",
  CREW_AVAILABILITY_COMMAND_CONFLICT: "Their days changed in another window. Reload the page and try again. Nothing was saved.",
  CREW_AVAILABILITY_CREW_NOT_FOUND: "This crew member isn't on your crew any more. Reload the page. Nothing was saved.",
  FORBIDDEN: "Only the signed-in builder can change crew days. Reload the page and check you are signed in. Nothing was saved.",
  UNAUTHENTICATED: "You are signed out. Sign in again to change crew days. Nothing was saved.",
};
export const availabilityRefusal = (code: string | undefined) =>
  (code && availabilityRefusals[code]) || "Their days could not be saved. Check your connection and try again.";

/** What the list shows under a name: their working days, and how many days off are coming up. */
export function availabilitySummary(availability: CrewAvailability | undefined, today: string) {
  if (!availability) return "Working days not set";
  const days = availability.workingDays.length === 7 ? "Every day"
    : availability.workingDays.length ? availability.workingDays.map(day => WEEKDAYS[day - 1]).join(", ") : "No working days";
  const ahead = availability.daysOff.filter(day => day >= today).length;
  return ahead ? `${days} · ${ahead} day${ahead === 1 ? "" : "s"} off coming up` : days;
}

export function availabilityCommand(crewId: string, expectedRevision: number, draft: AvailabilityDraft, commandId: string) {
  return { version: "crew-availability.v1", commandId, crewId, expectedRevision,
    workingDays: [...draft.workingDays].sort((a, b) => a - b), daysOff: [...draft.daysOff].sort() } as const;
}

export class AvailabilitySaveError extends Error {}

/** Posts one availability. A retry of the same days keeps its commandId, so it replays, not duplicates. */
export async function saveAvailability(crewId: string, expectedRevision: number, draft: AvailabilityDraft,
  pending: { current: { payload: string; commandId: string } | null }) {
  const payload = JSON.stringify([crewId, expectedRevision, draft]);
  if (pending.current?.payload !== payload) pending.current = { payload, commandId: crypto.randomUUID() };
  const response = await fetch(AVAILABILITY_PATH, { method: "POST", cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(availabilityCommand(crewId, expectedRevision, draft, pending.current.commandId)) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new AvailabilitySaveError(data.code);
  pending.current = null;
  return data as CrewAvailability;
}

export function AvailabilityEditor({ contact, availability, onDone }: {
  contact: CrewContact; availability: CrewAvailability | undefined; onDone: () => void;
}) {
  const [draft, setDraft] = useState<AvailabilityDraft>({
    workingDays: availability?.workingDays ?? [1, 2, 3, 4, 5], daysOff: availability?.daysOff ?? [] });
  const [dayOff, setDayOff] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const undo = useUndo();
  const pending = useRef<{ payload: string; commandId: string } | null>(null);
  const { availabilitySaved } = useCrewContacts();

  const toggle = (day: number) => setDraft(current => ({ ...current, workingDays: current.workingDays.includes(day)
    ? current.workingDays.filter(value => value !== day) : [...current.workingDays, day] }));
  const addDayOff = () => {
    setDraft(current => withPendingDayOff(current, dayOff));
    setDayOff("");
  };

  async function save() {
    undo.close();
    setBusy(true);
    setProblem("");
    try {
      // A date picked but not yet added still counts: Save never drops it.
      availabilitySaved([await saveAvailability(contact.crewId, availability?.revision ?? 0, withPendingDayOff(draft, dayOff), pending)]);
      onDone();
    } catch (error) {
      setProblem(availabilityRefusal(error instanceof AvailabilitySaveError ? error.message : undefined));
    } finally {
      setBusy(false);
    }
  }

  return <div className="crew-panel form" role="group" aria-label={`Working days and days off for ${contact.displayName}`}>
    <fieldset disabled={busy} className="crew-days">
      <legend>Working days</legend>
      {WEEKDAYS.map((name, index) => <label key={name}>
        <input type="checkbox" checked={draft.workingDays.includes(index + 1)} onChange={() => toggle(index + 1)}/>{name}
      </label>)}
    </fieldset>
    <h4>Days off</h4>
    {draft.daysOff.length ? <ul className="crew-list" aria-label="Days off">
      {draft.daysOff.map(day => <li key={day}><span>{shortDate(day) || day} {day.slice(0, 4)}</span>
        <button type="button" className="btn small" disabled={busy} aria-label={`Remove day off ${day}`}
          onClick={() => {
            setDraft(current => ({ ...current, daysOff: current.daysOff.filter(value => value !== day) }));
            undo.offer({ message: `Day off ${shortDate(day) || day} removed.`, restore: () => setDraft(current => withPendingDayOff(current, day)) });
          }}>Remove</button>
      </li>)}
    </ul> : <p>No days off.</p>}
    <label>Add a day off<input type="date" value={dayOff} disabled={busy} onChange={event => setDayOff(event.currentTarget.value)}/></label>
    <div className="form-actions"><button type="button" className="btn small" disabled={busy || !dayOff} onClick={addDayOff}>Add day off</button></div>
    <UndoBar undo={undo}/>
    {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
    <div className="form-actions">
      <button type="button" className="btn" disabled={busy} onClick={onDone}>Cancel</button>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save days"}</button>
    </div>
  </div>;
}
