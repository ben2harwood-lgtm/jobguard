import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FINISH_STEPS, FinishSteps, accountBuildsItself, finishStep, workTabLink } from "./finish-walk";

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const jobId = "00000000-0000-4000-8000-0000000000aa";

describe("CW-28 Finish and bill", () => {
  it("opens the step the job is at", () => {
    expect(finishStep(null)).toBe("done");
    expect(finishStep({ finished: false, locked: false, closed: false })).toBe("done");
    expect(finishStep({ finished: true, locked: false, closed: false })).toBe("account");
    expect(finishStep({ finished: true, locked: true, closed: false })).toBe("check");
    // A locked account counts as finished work even if the marker was cancelled after locking.
    expect(finishStep({ finished: false, locked: true, closed: false })).toBe("check");
  });

  it("builds the final account only on its own step, never before the work is finished", () => {
    expect(FINISH_STEPS.map(step => accountBuildsItself(step.id))).toEqual([false, true, false, false]);
    expect(accountBuildsItself(finishStep({ finished: false, locked: false, closed: false }))).toBe(false);
    expect(accountBuildsItself(finishStep({ finished: true, locked: false, closed: false }))).toBe(true);
  });

  it("sends a link to an extra on the Work tab there, and leaves every other link alone", () => {
    expect(workTabLink(jobId, "#variation-0b1c")).toBe(`/jobs/${jobId}/work#variation-0b1c`);
    for (const href of [null, "#finish-check", `/jobs/${jobId}/money#customer-invoices`, "#variation-a b"]) expect(workTabLink(jobId, href)).toBeNull();
  });

  it("shows four steps in job order, only the current one open, done ones marked, each header a 48px fold", () => {
    const html = renderToStaticMarkup(<FinishSteps jobId={jobId} current="account" done={new Set(["done"])} body={id => <p>body {id}</p>}/>);
    expect(FINISH_STEPS.map(step => step.title)).toEqual(["1. Is all the work done?", "2. Build the final account and check the lines",
      "3. Final Check: anything you did and didn't bill", "4. The invoice"]);
    expect(html.match(/<details/gu)).toHaveLength(4);
    expect(html.match(/<details[^>]*open=""/gu)).toHaveLength(1);
    expect(html).toMatch(/<details id="finish-account" class="work-stage" open="">/u);
    expect(html.match(/>Done</gu)).toHaveLength(1);
    expect(html).toContain("Nothing is sent from here.");
    expect(html).toContain(`href="/jobs/${jobId}/work"`);
  });
});
