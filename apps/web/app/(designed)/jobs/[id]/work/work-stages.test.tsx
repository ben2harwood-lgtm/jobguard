import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { WorkStages, openWorkStage, type WorkStageContent } from "./work-stages";

beforeAll(() => vi.stubGlobal("React", React));
const all: WorkStageContent = { job: <p>quote</p>, plan: <p>plan</p>, site: <p>site</p>, more: <p>more</p> };
const statuses = ["draft", "quoting", "accepted", "live", "invoiced", "paid", "lost"] as const;
const openStages = (html: string) => [...html.matchAll(/<details id="stage-([a-z]+)" class="work-stage"( open="")?/gu)].filter(match => match[2]).map(match => match[1]);

describe("CW-09 the Work tab folds to the job's stage", () => {
  it("an accepted job with a work plan opens the plan; every other job opens its quote, extras and final account", () => {
    for (const status of statuses) expect(openWorkStage(status, true, all)).toBe(status === "accepted" ? "plan" : "job");
    // Without the work plan, an accepted job starts from its quote.
    expect(openWorkStage("accepted", false, all)).toBe("job");
    expect(openWorkStage("accepted", true, { job: all.job })).toBe("job");
  });
  it.each(statuses)("exactly one stage is open for a %s job, and every stage has a one-line header", status => {
    const html = renderToStaticMarkup(<WorkStages status={status} planned stages={all}/>);
    expect(openStages(html)).toHaveLength(1);
    expect([...html.matchAll(/<summary>/gu)]).toHaveLength(4);
    for (const title of ["Quote, extras and final account", "Plan and crew", "On site", "More for this job"]) expect(html).toContain(`<span>${title}</span>`);
  });
  it("a stage with nothing in it is left out, and the job's sections stay one named workspace region", () => {
    const html = renderToStaticMarkup(<WorkStages status="live" planned={false} stages={{ job: all.job, plan: null, site: null, more: all.more }} chips={{ job: "2 priced extras waiting" }}/>);
    expect(html).not.toContain("Plan and crew");
    expect(html).not.toContain("On site");
    expect(html).toContain('aria-label="Job workspace"');
    expect(html).toContain('<small class="work-stage-chip">2 priced extras waiting</small>');
    expect(openStages(html)).toEqual(["job"]);
  });
});
