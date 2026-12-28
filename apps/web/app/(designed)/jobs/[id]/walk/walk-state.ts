import type { WalkEntryCommand, WalkEntryView, WalkSession } from "@jobguard/api/workspace";

export type EntryView = Omit<WalkEntryView, "deviceCapturedAt" | "serverReceivedAt" | "photo"> & {
  deviceCapturedAt: string; serverReceivedAt: string;
  // WALK-PHOTO: whether the photo's bytes have reached the server and been checked (JSON dates are strings).
  photo?: { state: NonNullable<WalkEntryView["photo"]>["state"]; verifiedAt: string | null } | null;
};
export type SessionView = Omit<WalkSession, "deviceStartedAt" | "serverReceivedAt"> & {
  deviceStartedAt: string; serverReceivedAt: string; entries: EntryView[];
};
export type EntryBody = WalkEntryCommand["entry"];

export function nextCaptureOrder(entries: readonly Pick<EntryView, "captureOrder">[]) {
  return Math.max(0, ...entries.map(entry => entry.captureOrder)) + 1;
}

// Room identity follows capture order. Neither device nor receipt clocks choose it.
export function currentRoom(entries: readonly EntryView[]) {
  return entries.filter(entry => entry.kind === "room").sort((a, b) => b.captureOrder - a.captureOrder)[0] ?? null;
}

export function newEntry(sessionId: string, entries: readonly EntryView[], entry: EntryBody,
  commandId: string, deviceCapturedAt: string): WalkEntryCommand {
  return { version: "v2-walk-entry-command.v1", sessionId, commandId,
    captureOrder: nextCaptureOrder(entries), expectedVersion: 0, deviceCapturedAt, entry };
}

export function validMeasurement(quantity: string) {
  return quantity.length <= 40 && /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/u.test(quantity) && /[1-9]/u.test(quantity);
}

// B1C: clock warnings remain visible even after an explicit filing.
export function needsRoom(entries: readonly EntryView[]) {
  return entries.filter(entry => entry.kind === "photo" &&
    (entry.link === "no_room" || entry.link === "waiting" || entry.clock.flagged));
}

// B1C: a photo filed under a room belongs to that room's summary, like a linked one.
export function roomSummaryEntries(entries: readonly EntryView[], roomName: string | null | undefined) {
  return entries.filter(entry => (entry.link === "linked" || entry.link === "filed") && entry.linkedRoom === roomName);
}

export function filingLabel(entry: EntryView) {
  return entry.link === "filed"
    ? `Filed under ${entry.linkedRoom} (taken in ${entry.originalLinkedRoom ?? "no room"})`
    : entry.link === "linked" ? entry.linkedRoom ?? "Room link needs checking" : "Room link needs checking";
}

// Codex P2 4705257589: a refused slot is permanent, so the preserved content goes back into the form to resubmit.
// Codex P2 4711069734: only the rejected entry's own fields come back, so other unsent drafts stay.
export function restoreEntry(entry: WalkEntryCommand["entry"]): { room?: string; note?: string; quantity?: string; unit?: string } | null {
  return entry.kind === "room" ? { room: entry.room }
    : entry.kind === "note" ? { note: entry.text }
    : entry.kind === "measurement" ? { quantity: entry.quantity, unit: entry.unit }
    : null;
}

// Codex P2 4705257574: in-app links and the job section buttons leave the walk without a beforeunload.
export function leavesWalk(target: { closest(selector: string): unknown } | null) {
  return Boolean(target?.closest("a[href], nav button"));
}

/** WALK-PHOTO: what a photo shows while its bytes are on the way, saved, or need another try. */
export type PhotoUpload = "uploading" | "failed" | "too_large" | "job_full" | "firm_full";

/** Plain words for a photo the pilot's photo limits turned away. */
export const PHOTO_LIMIT_WORDS = {
  too_large: "That photo is too big to keep. Take it again.",
  job_full: "This job has reached its photo limit (100 photos). This photo wasn't kept.",
  firm_full: "Your firm has used all its photo space for now. This photo wasn't kept. Ask us for more space.",
} as const;
export type PhotoLimit = keyof typeof PHOTO_LIMIT_WORDS;
export const PHOTO_LIMIT_CODES: Record<string, PhotoLimit> = {
  PHOTO_TOO_LARGE: "too_large", JOB_PHOTO_LIMIT: "job_full", FIRM_PHOTO_SPACE_FULL: "firm_full",
};

/** Longest side, in pixels, and JPEG quality the phone shrinks a walk photo to before it is sent. */
export const PHOTO_SHRINK = { longestSide: 2048, quality: 0.8 } as const;
export function shrunkSize(width: number, height: number) {
  const scale = Math.min(1, PHOTO_SHRINK.longestSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

export function photoStatus(entry: Pick<EntryView, "photo">, upload: PhotoUpload | undefined) {
  if (entry.photo?.state === "verified") return "saved";
  if (upload) return upload;
  return entry.photo?.state === "rejected" ? "failed" : "waiting";
}

/** G1 walk 28 Dec: the phone's own time for an entry, as a UK date and time ("28 December 2026, 10:04"), never the raw value. */
export function walkEntryTime(iso: string) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const date = at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  return `${date}, ${time}`;
}
