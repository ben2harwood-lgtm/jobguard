import React from "react";
import { extraWorkActionsV1 } from "@jobguard/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("../../approvals/extras/request-evidence", () => ({ RequestEvidence: () => null }));
import type { Loaded } from "../inbox";
import { loadSurveyorHome } from "./load";
import { surveyorHome, type SurveyorData, type WorkItem } from "./model";
import { SurveyorHomeView } from "./surveyor-home";

const item = (id: string, nextAction: WorkItem["nextAction"], ownerRoles = ["surveyor"]): WorkItem =>
  ({ jobId: "job", extraId: id, description: `Work ${id}`, orderReference: `REF-${id}`, rateCode: null, ownerRoles, nextAction, state: "x" });
const data = (items: WorkItem[] = [], over: Partial<SurveyorData> = {}): SurveyorData => ({ role: "surveyor", items, unreadable: 0, extras: [], ...over });
const html = (loaded: Loaded<SurveyorData> | null) => renderToStaticMarkup(<SurveyorHomeView loaded={loaded} open={null} onOpen={() => {}} onRetry={() => {}}/>);

describe("what needs a surveyor", () => {
  it("names each kind of work and leaves other people's out", () => {
    const home = surveyorHome(data([item("p", "price"), item("c", "decide_entitlement"), item("u", "obtain_instruction"), item("d", "resolve_duplicate"),
      item("r", "revise"), item("k", "correct_price"), item("s", "submit"), item("other", "export", ["finance"])]));
    expect(home.needs.map(x => x.kind)).toEqual(["Price", "Check", "Check", "Duplicate", "Price again", "Price again"]);
    expect(home.also).toEqual(["One priced extra is ready to submit."]);
  });
  it("loses no action the work list gives a surveyor", () => {
    // Actions owned by others on main; anything new must be placed as a row, a line, or listed here on purpose.
    const notSurveyors = ["add_evidence", "approve_or_reject", "client_approve_or_reject", "export", "chase_billing", "chase_payment", "chase_balance"];
    for (const action of extraWorkActionsV1.filter(a => !notSurveyors.includes(a))) {
      const home = surveyorHome(data([item("x", action)]));
      expect(home.needs.length + home.also.length, action).toBe(1);
    }
  });
});

describe("surveyor home states", () => {
  it("shows the count and links to today's screen, deciding nothing itself", () => {
    const page = html({ status: "ready", data: data([item("p", "price")]) });
    expect(page).toContain("One extra needs you.");
    expect(page).toContain('href="/approvals/extras#extra-p"');
    expect(page).not.toMatch(/Undo|Save /);
  });
  it("never says nothing is waiting when an extra could not be read", () => {
    expect(html({ status: "ready", data: data() })).toContain("Nothing is waiting on you.");
    expect(html({ status: "ready", data: data([], { unreadable: 1 }) })).not.toContain("Nothing is waiting on you.");
    expect(html({ status: "ready", data: data([], { role: "supervisor" }) })).toContain("This home is for surveyors.");
  });
  it("does not ask for the work list when the person is not a surveyor", async () => {
    const read = vi.fn(async () => new Response(JSON.stringify({ role: "operative", extras: [] }))) as unknown as typeof fetch;
    expect(await loadSurveyorHome(read)).toMatchObject({ status: "ready", data: { role: "operative" } });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
