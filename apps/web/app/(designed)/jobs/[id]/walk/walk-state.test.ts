import { describe, expect, it } from "vitest";
import { needsRoom, filingLabel, roomSummaryEntries, currentRoom, leavesWalk, newEntry, nextCaptureOrder, photoStatus, PHOTO_LIMIT_CODES, PHOTO_LIMIT_WORDS, shrunkSize, restoreEntry, validMeasurement, walkEntryTime, type EntryView } from "./walk-state";

const row = (captureOrder: number, room: string, deviceCapturedAt: string) =>
  ({ captureOrder, room, kind: "room", deviceCapturedAt } as EntryView);
describe("B1B device capture order", () => {
  it("starts at one and resumes after the largest saved slot, independent of clocks", () => {
    const entries = [row(3, "Hall", "2000-01-01"), row(1, "Kitchen", "2099-01-01")];
    expect(nextCaptureOrder([])).toBe(1);
    expect(nextCaptureOrder(entries)).toBe(4);
    expect(currentRoom(entries)?.room).toBe("Hall");
    expect(entries[0]?.captureOrder).toBe(3);
    const command = newEntry("session", entries, { kind: "note", text: "Check tiles" }, "command", "phone-clock");
    expect(command).toEqual({ version: "v2-walk-entry-command.v1", sessionId: "session", commandId: "command",
      captureOrder: 4, expectedVersion: 0, deviceCapturedAt: "phone-clock", entry: { kind: "note", text: "Check tiles" } });
  });
  it.each(["0", "-1", "01", "1e2", "1.1234567", "NaN", " 1", "1."])("refuses invalid quantity %s", value => {
    expect(validMeasurement(value)).toBe(false);
  });
  it.each(["1", "14.5", "0.000001", "1.123456"])("keeps exact quantity %s", value => {
    expect(validMeasurement(value)).toBe(true);
  });
});

describe("B1C needs-room helpers", () => {
  const photo = (link: EntryView["link"], flagged = false) => ({ kind: "photo", captureOrder: 1, link,
    clock: { flagged, differenceSeconds: 0 }, linkedRoom: "Hall", originalLinkedRoom: null } as EntryView);
  it("includes no-room, waiting and clock-flagged photos only", () => {
    const rows = [photo("no_room"), photo("waiting"), photo("linked", true), photo("linked"),
      photo("filed"), { ...photo("room", true), kind: "room" } as EntryView];
    expect(needsRoom(rows)).toEqual(rows.slice(0, 3));
    expect(needsRoom([photo("filed", true)])).toHaveLength(1);
  });
  it("labels both the corrected room and the original room", () => {
    expect(filingLabel(photo("filed"))).toBe("Filed under Hall (taken in no room)");
    expect(filingLabel({ ...photo("filed"), originalLinkedRoom: "Kitchen" }))
      .toBe("Filed under Hall (taken in Kitchen)");
    expect(filingLabel(photo("waiting"))).toBe("Room link needs checking");
  });
  it("puts filed photos in their destination room's summary and keeps unfiled ones out", () => {
    const rows = [photo("linked"), photo("filed"), { ...photo("filed"), linkedRoom: "Kitchen" } as EntryView,
      photo("no_room"), photo("waiting")];
    expect(roomSummaryEntries(rows, "Hall")).toEqual(rows.slice(0, 2));
    expect(roomSummaryEntries(rows, "Kitchen")).toEqual([rows[2]]);
  });
});

describe("Codex P2 repairs", () => {
  it("restores a refused entry's content for resubmission", () => {
    expect(restoreEntry({ kind: "room", room: "Hall" })).toEqual({ room: "Hall" });
    expect(restoreEntry({ kind: "note", text: "Damp" })).toEqual({ note: "Damp" });
    expect(restoreEntry({ kind: "measurement", quantity: "2.5", unit: "m" })).toEqual({ quantity: "2.5", unit: "m" });
  });
  it("treats links and section buttons as leaving the walk", () => {
    const at = (match: string | null) => ({ closest: (selector: string) => (match && selector.includes(match) ? {} : null) });
    expect(leavesWalk(at("a[href]"))).toBe(true);
    expect(leavesWalk(at("nav button"))).toBe(true);
    expect(leavesWalk(at(null))).toBe(false);
    expect(leavesWalk(null)).toBe(false);
  });
});

describe("WALK-PHOTO photo status, limits and shrinking", () => {
  it("shows saved once verified, else the upload state, and plain words when a limit turned it away", () => {
    expect(photoStatus({ photo: { state: "verified", verifiedAt: "2026-12-21T00:00:00Z" } }, "firm_full")).toBe("saved");
    expect(photoStatus({ photo: { state: "not_uploaded", verifiedAt: null } }, "uploading")).toBe("uploading");
    expect(photoStatus({ photo: { state: "not_uploaded", verifiedAt: null } }, "job_full")).toBe("job_full");
    expect(photoStatus({ photo: { state: "not_uploaded", verifiedAt: null } }, undefined)).toBe("waiting");
    expect(PHOTO_LIMIT_CODES).toEqual({ PHOTO_TOO_LARGE: "too_large", JOB_PHOTO_LIMIT: "job_full", FIRM_PHOTO_SPACE_FULL: "firm_full" });
    expect(PHOTO_LIMIT_WORDS.job_full).toBe("This job has reached its photo limit (100 photos). This photo wasn't kept.");
    for (const words of Object.values(PHOTO_LIMIT_WORDS)) expect(words).not.toMatch(/[A-Z]{2,}_|JobGuard|byte/u);
  });
  it("shrinks the longest side to 2048 px and leaves smaller photos alone", () => {
    expect(shrunkSize(4032, 3024)).toEqual({ width: 2048, height: 1536, scale: 2048 / 4032 });
    expect(shrunkSize(3000, 6000)).toEqual({ width: 1024, height: 2048, scale: 2048 / 6000 });
    expect(shrunkSize(1600, 1200)).toEqual({ width: 1600, height: 1200, scale: 1 });
  });
});

describe("G1 walk 28 Dec: Walk order shows a time a builder can read", () => {
  it("shows the phone's time as a UK date and time, never the raw stored value", () => {
    expect(walkEntryTime("2026-12-28T10:04:24.169Z")).toBe("28 December 2026, 10:04");
    expect(walkEntryTime("2026-07-01T09:05:00.000Z")).toBe("1 July 2026, 10:05");
  });
  it("shows nothing rather than a broken value", () => {
    expect(walkEntryTime("not a time")).toBe("");
  });
});
