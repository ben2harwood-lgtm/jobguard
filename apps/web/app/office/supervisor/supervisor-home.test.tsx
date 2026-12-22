import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("../../approvals/extras/request-evidence", () => ({ RequestEvidence: () => null }));
import type { Loaded } from "../inbox";
import { loadSupervisorHome } from "./load";
import { supervisorHome, type HomeData, type SupervisorExtra } from "./model";
import { SupervisorHomeView } from "./supervisor-home";

const extra = (id: string, over: Partial<SupervisorExtra> = {}): SupervisorExtra => ({ extraId: id, jobId: "job", orderReference: `REF-${id}`, description: `Work ${id}`, note: "",
  state: "awaiting_approval", hasPhoto: false, residentConfirmed: false, quotedPence: 1000, netPence: 1000, requestId: `req-${id}`, nextStepIndex: 0, nextStepRole: "supervisor", linkIssued: false, outcome: null, ...over });
const queued = (id: string, step = 0) => ({ variation_id: id, request_id: `req-${id}`, step_index: step, overdue: false, escalated: false });
const data = (over: Partial<HomeData> = {}): HomeData => ({ role: "supervisor", extras: [], queue: [], toWithdraw: 0, ...over });
const html = (loaded: Loaded<HomeData> | null, open: string | null = null) => renderToStaticMarkup(<SupervisorHomeView loaded={loaded} open={open} onOpen={() => {}} onRetry={() => {}}/>);
const ready = (over: Partial<HomeData> = {}) => html({ status: "ready", data: data(over) });

describe("what waits on a supervisor", () => {
  it("lists only extras queued for this person at the next step", () => {
    const extras = [extra("a"), extra("other-step"), extra("not-queued"), extra("done", { outcome: "approved" })];
    const home = supervisorHome(data({ extras, queue: [queued("a"), queued("other-step", 1), queued("done")] }));
    expect(home.waiting.map(x => x.extraId)).toEqual(["a"]);
  });
  it("totals only when every price is known", () => {
    const extras = [extra("a"), extra("b", { netPence: null, quotedPence: null })];
    expect(supervisorHome(data({ extras, queue: [queued("a"), queued("b")] })).total).toBeNull();
    expect(ready({ extras, queue: [queued("a"), queued("b")] })).not.toContain("together");
    expect(ready({ extras: [extra("a"), extra("b")], queue: [queued("a"), queued("b")] })).toContain("Worth £20.00 together.");
  });
  it("keeps the other things that wait, by role", () => {
    const extras = [extra("priced", { state: "logged", requestId: null }), extra("client", { nextStepRole: "client_approver" })];
    expect(supervisorHome(data({ extras, toWithdraw: 2 })).also).toEqual(["One priced extra is ready to submit.", "2 extras to withdraw."]);
    expect(supervisorHome(data({ extras, role: "commercial_manager" })).also).toEqual(["One extra to send to the client."]);
  });
});

describe("supervisor home states", () => {
  it("says nothing is waiting only when every read succeeded", () => {
    expect(ready()).toContain("Nothing is waiting on you.");
    expect(ready({ toWithdraw: null })).not.toContain("Nothing is waiting on you.");
    expect(ready({ toWithdraw: null })).toContain("there may be more");
  });
  it("shows loading, failure and refusal without numbers", () => {
    expect(html(null)).toContain("Getting your work…");
    expect(html({ status: "failed" })).toContain("Nothing has changed or been lost.");
    expect(html({ status: "refused" })).toContain("Your office admin can change that.");
    expect(ready({ role: "operative" })).toContain("This home is for supervisors.");
  });
  it("never offers to approve or undo from here", () => {
    const page = ready({ extras: [extra("a")], queue: [queued("a")] });
    expect(page).toContain("One extra needs your decision.");
    expect(page).toContain('href="/approvals/extras#extra-a"');
    expect(page).not.toMatch(/Undo|>Approve /);
  });
});

describe("loading the home", () => {
  const read = (extras: number, list: number, listBody: unknown = { items: [{}], unreadable: [] }) => vi.fn(async (url: string) => url.startsWith("/api/northside")
    ? new Response(JSON.stringify({ role: "supervisor", extras: [], queue: [] }), { status: extras })
    : new Response(JSON.stringify(listBody), { status: list })) as unknown as typeof fetch;
  it("reads both, and leaves the count unknown when the second is incomplete", async () => {
    expect(await loadSupervisorHome(read(200, 200))).toMatchObject({ status: "ready", data: { toWithdraw: 1 } });
    expect(await loadSupervisorHome(read(200, 503))).toMatchObject({ status: "ready", data: { toWithdraw: null } });
    expect(await loadSupervisorHome(read(200, 200, { items: [], unreadable: [{}] }))).toMatchObject({ data: { toWithdraw: null } });
    expect(await loadSupervisorHome(read(401, 200))).toEqual({ status: "signedOut" });
    expect(await loadSupervisorHome(read(403, 200))).toEqual({ status: "refused" });
    expect(await loadSupervisorHome(read(503, 200))).toEqual({ status: "failed" });
  });
});
