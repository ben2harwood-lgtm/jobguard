import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { dismissToday, londonClock, londonMonday, loggedOn, nudgeWindow, readDismissed, readPrefs, writePrefs } from "./nudges";
import { findNudge, NudgeCard } from "./nudge-card";
import { Reminders } from "./reminders-screen";
import { guideScope } from "./guide-state";
import type { Workspace } from "./designed-ui";

// Drive the two small components' real effects and cleanups, as in jobs-page-session.test.ts.
const hooks = vi.hoisted(() => ({
  cursor: 0, states: [] as unknown[], effects: [] as (() => (() => void) | void)[],
  reset() { this.cursor = 0; this.states.length = 0; this.effects.length = 0; },
}));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.states)) hooks.states[index] = initial;
    return [hooks.states[index], (value: unknown) => { hooks.states[index] = value; }];
  },
  useEffect: (effect: () => (() => void) | void) => { hooks.effects.push(effect); },
}));
vi.mock("./designed-ui", () => ({ Card: () => null, Head: () => null, Screen: () => null, Shell: () => null }));

function elementWith(node: React.ReactNode, prop: string, value: string): React.ReactElement<Record<string, unknown>> | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<Record<string, unknown>>(child)) continue;
    if (child.props[prop] === value) return child;
    const found = elementWith(child.props.children as React.ReactNode, prop, value);
    if (found) return found;
  }
}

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
  it("keeps the real reminder switches and dismissal separate for firms sharing a practice tenant", () => {
    vi.stubGlobal("React", React);
    const workspace = (pageSession: string) => ({ tenantId: "shared-practice", session: { pageSession } }) as Workspace;
    const a = workspace("firm-a"), b = workspace("firm-b");
    hooks.reset(); Reminders({ workspace: a }); hooks.effects.shift()!();
    hooks.cursor = 0;
    const screen = Reminders({ workspace: a });
    (elementWith(screen, "aria-label", "End-of-day check")!.props.onChange as () => void)();
    expect(readPrefs(guideScope(a))).toEqual({ daily: false, friday: true });
    hooks.reset(); Reminders({ workspace: b }); hooks.effects.shift()!();
    expect(hooks.states[0]).toEqual(on);
    dismissToday(guideScope(a), at("2026-12-16T19:00:00Z"));
    expect(nudgeWindow(at("2026-12-16T19:00:00Z"), readPrefs(guideScope(b)), readDismissed(guideScope(b)))).toBe("daily");
  });
  it("does not read or write a shared fallback key without a verified page session", () => {
    writePrefs(null, { daily: false, friday: false });
    dismissToday(null, at("2026-12-16T19:00:00Z"));
    expect(readPrefs(null)).toEqual(on);
    expect(readDismissed(null)).toBeNull();
    expect(store.size).toBe(0);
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
  it("friday: malformed replies fail closed instead of claiming an update is unsent", async () => {
    for (const body of [{}, { snapshot: {} }, { snapshot: { sentAt: false } }, { snapshot: { sentAt: "invalid" } }, { snapshot: [] }, null]) {
      request.mockImplementation(async () => Response.json(body));
      expect(await findNudge("friday", jobs, at("2026-12-18T15:30:00Z"), signal)).toBeNull();
    }
    request.mockImplementation(async () => Response.json({ snapshot: { sentAt: null } }));
    expect(await findNudge("friday", jobs, at("2026-12-18T15:30:00Z"), signal)).toEqual({ kind: "friday", job: jobs[0] });
  });
  it("an aborted effect cannot erase the prompt found by the newer effect", async () => {
    vi.stubGlobal("React", React);
    hooks.reset();
    let rejectOld!: (error: Error) => void;
    request.mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce(Response.json({ entries: [] }));
    const now = () => at("2026-12-16T19:00:00Z");
    NudgeCard({ scope: "firm-a", jobs: [jobs[0]!], now });
    const cleanupOld = hooks.effects.shift()!()!;
    cleanupOld();
    hooks.cursor = 0;
    NudgeCard({ scope: "firm-a", jobs: [jobs[1]!], now });
    const cleanupNew = hooks.effects.shift()!()!;
    try {
      await vi.waitFor(() => expect(hooks.states[0]).toEqual({ kind: "daily", job: jobs[1] }));
      rejectOld(new DOMException("Aborted", "AbortError"));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(hooks.states[0]).toEqual({ kind: "daily", job: jobs[1] });
    } finally { cleanupNew(); }
  });
});
