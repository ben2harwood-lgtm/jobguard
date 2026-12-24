import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissToday, londonClock, londonMonday, loggedOn, nudgeWindow, readDismissed, readPrefs, writePrefs } from "./nudges";
import { findNudge } from "./nudge-card";

const on = { daily: true, friday: true };
// 18 Dec 2026 is a Friday; UK time is GMT in December.
const at = (iso: string) => new Date(iso);

describe("CW-33 reminder windows", () => {
  it("reads UK day, hour and weekday, across the clocks going forward", () => {
    expect(londonClock(at("2026-12-18T15:00:00Z"))).toEqual({ day: "2026-12-18", hour: 15, weekday: 4 });
    expect(londonClock(at("2026-12-18T23:30:00Z"))).toEqual({ day: "2026-12-18", hour: 23, weekday: 4 });
    // BST: 17:30 UTC on 1 July is 18:30 in the UK.
    expect(londonClock(at("2026-07-01T17:30:00Z"))).toEqual({ day: "2026-07-01", hour: 18, weekday: 2 });
    expect(londonMonday(at("2026-12-20T10:00:00Z"))).toBe("2026-12-14");
    expect(londonMonday(at("2026-12-14T00:10:00Z"))).toBe("2026-12-14");
  });
  it("shows the daily check from 6pm, and Friday's from 3pm on a Friday, never both", () => {
    expect(nudgeWindow(at("2026-12-16T17:59:00Z"), on, null)).toBeNull();
    expect(nudgeWindow(at("2026-12-16T18:00:00Z"), on, null)).toBe("daily");
    expect(nudgeWindow(at("2026-12-18T14:59:00Z"), on, null)).toBeNull();
    expect(nudgeWindow(at("2026-12-18T15:00:00Z"), on, null)).toBe("friday");
    expect(nudgeWindow(at("2026-12-18T19:00:00Z"), on, null)).toBe("friday");
    expect(nudgeWindow(at("2026-12-18T19:00:00Z"), { daily: true, friday: false }, null)).toBe("daily");
    expect(nudgeWindow(at("2026-12-16T19:00:00Z"), { daily: false, friday: true }, null)).toBeNull();
  });
  it("stays away for the rest of the day once dismissed, and comes back the next day", () => {
    expect(nudgeWindow(at("2026-12-16T19:00:00Z"), on, "2026-12-16")).toBeNull();
    expect(nudgeWindow(at("2026-12-17T19:00:00Z"), on, "2026-12-16")).toBe("daily");
  });
  it("counts a note received on the UK day only", () => {
    expect(loggedOn("2026-12-16", ["2026-12-16T08:00:00Z"])).toBe(true);
    expect(loggedOn("2026-12-16", ["2026-12-15T23:59:00Z", "2026-12-17T00:00:00Z"])).toBe(false);
    expect(loggedOn("2026-12-16", [])).toBe(false);
  });
});

describe("CW-33 switches and dismissal, kept on this phone", () => {
  let store: Map<string, string>;
  beforeEach(() => { store = new Map(); vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } }); });
  afterEach(() => vi.unstubAllGlobals());
  it("are on unless switched off, per firm", () => {
    expect(readPrefs("a")).toEqual(on);
    writePrefs("a", { daily: false, friday: true });
    expect(readPrefs("a")).toEqual({ daily: false, friday: true });
    expect(readPrefs("b")).toEqual(on);
    store.set("cw33.nudges.v1:a", "{bad");
    expect(readPrefs("a")).toEqual(on);
  });
  it("records the UK day it was dismissed", () => {
    dismissToday("a", at("2026-12-16T23:30:00Z"));
    expect(readDismissed("a")).toBe("2026-12-16");
    expect(readDismissed("b")).toBeNull();
  });
});

describe("CW-33 which job to prompt about", () => {
  const request = vi.fn<typeof fetch>();
  beforeEach(() => { request.mockReset(); vi.stubGlobal("fetch", request); });
  afterEach(() => vi.unstubAllGlobals());
  const jobs = [{ id: "j1", title: "Kitchen" }, { id: "j2", title: "Bathroom" }];
  const signal = new AbortController().signal;
  it("daily: the first live job with no note today; a failed read is skipped", async () => {
    request.mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ entries: [{ receivedAt: "2026-12-15T09:00:00Z" }] }));
    expect(await findNudge("daily", jobs, at("2026-12-16T19:00:00Z"), signal)).toEqual({ kind: "daily", job: jobs[1] });
    expect(request.mock.calls.map(call => call[0])).toEqual(["/api/jobs/j1/friday-update/diary?week=2026-12-14", "/api/jobs/j2/friday-update/diary?week=2026-12-14"]);
  });
  it("daily: nothing when every live job has a note today", async () => {
    request.mockImplementation(async () => Response.json({ entries: [{ receivedAt: "2026-12-16T10:00:00Z" }] }));
    expect(await findNudge("daily", jobs, at("2026-12-16T19:00:00Z"), signal)).toBeNull();
  });
  it("daily: an unreadable or malformed diary does not mean nothing was logged", async () => {
    for (const body of [{}, { entries: null }, { entries: [{ receivedAt: "invalid" }] }]) {
      request.mockImplementation(async () => Response.json(body));
      expect(await findNudge("daily", jobs, at("2026-12-16T19:00:00Z"), signal)).toBeNull();
    }
  });
  it("friday: the first live job whose update for this week isn't sent", async () => {
    request.mockResolvedValueOnce(Response.json({ snapshot: { sentAt: "2026-12-18T10:00:00Z" } }))
      .mockResolvedValueOnce(Response.json({ snapshot: null }));
    expect(await findNudge("friday", jobs, at("2026-12-18T15:30:00Z"), signal)).toEqual({ kind: "friday", job: jobs[1] });
    expect(request.mock.calls[0]![0]).toBe("/api/jobs/j1/friday-update?week=2026-12-14");
  });
  it("friday: nothing when the update can't be read (for example off the full app)", async () => {
    request.mockImplementation(async () => new Response("", { status: 404 }));
    expect(await findNudge("friday", jobs, at("2026-12-18T15:30:00Z"), signal)).toBeNull();
  });
});
