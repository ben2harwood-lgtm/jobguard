import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { extraState, jobLine, readExtras, readJobs, type PhoneExtra, type PhoneJob } from "./model";
import { ExtrasView, HomeView } from "./phone";

const id = "00000000-0000-4000-8000-000000000001";
const head = { environment: "synthetic_demo", realExternalActions: 0, truncated: false };
const job: PhoneJob = { jobId: id, workOrderId: id, reference: "WO-100", priority: "urgent", issuedOn: "2026-12-01", dueOn: "2026-12-24", openVisitId: null,
  place: { lines: ["12 Fictional Road"], town: "Practice Town", postcode: "ZZ1 1ZZ" }, orderedWork: [{ description: "Renew a window sill", quantity: "1", unit: "each" }], orderedWorkCount: 1 };
const extra: PhoneExtra = { extraId: id, jobId: id, orderReference: "WO-100", description: "Replace a cracked sill", state: "awaiting_approval", hasPhoto: true, residentConfirmed: true, quotedPence: 12345, outcome: null };
const answer = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("operative's phone reads", () => {
  it("reads the two site lists", async () => {
    expect(await readJobs(answer(200, { version: "site-assigned-jobs.v2", ...head, jobs: [job] }))).toMatchObject({ kind: "ready", items: [job] });
    expect(await readExtras(answer(200, { version: "site-my-extras.v1", ...head, canRecordProceed: true, extras: [extra] }))).toMatchObject({ kind: "ready", items: [extra] });
  });
  it("keeps signed out, refused and failed apart", async () => {
    expect(await readJobs(answer(401))).toEqual({ kind: "signedOut" });
    expect(await readJobs(answer(403))).toEqual({ kind: "refused" });
    expect(await readJobs(answer(503))).toEqual({ kind: "failed" });
    expect(await readJobs(answer(200, { nonsense: true }))).toEqual({ kind: "failed" });
  });
});

describe("operative's phone words", () => {
  it("says when a job is due", () => {
    expect(jobLine(job)).toBe("Urgent. Due 24 December");
    expect(jobLine({ ...job, priority: "routine", dueOn: null })).toBe("Issued 1 December");
  });
  it("says Go ahead only for an approval on record", () => {
    expect(extraState(extra).words).toBe("Being checked");
    expect(extraState({ ...extra, outcome: "approved" }).words).toBe("Go ahead");
    expect(extraState({ ...extra, outcome: "rejected" }).words).toBe("Not agreed");
    expect(extraState({ ...extra, outcome: "approved", state: "duplicate" }).words).toBe("Already logged");
    expect(extraState({ ...extra, outcome: "withdrawn" }).words).toBe("Withdrawn");
  });
  it("shows one main button on Home, to today's capture, and never a price", () => {
    const home = renderToStaticMarkup(<HomeView state={{ kind: "ready", items: [job], truncated: false }} date="Tuesday 22 December" retry={() => {}}/>);
    expect(home).toContain('href="/site/extra"');
    expect(home).toContain("WO-100");
    const list = renderToStaticMarkup(<ExtrasView state={{ kind: "ready", items: [{ ...extra, outcome: "approved" }], truncated: false }} retry={() => {}}/>);
    expect(list).toContain("Go ahead");
    expect(list).not.toMatch(/£|123\.45|12345/u);
  });
  it("says so when there is nothing", () => {
    expect(renderToStaticMarkup(<ExtrasView state={{ kind: "ready", items: [], truncated: false }} retry={() => {}}/>)).toContain("Nothing logged yet.");
    const home = renderToStaticMarkup(<HomeView state={{ kind: "ready", items: [], truncated: false }} date="" retry={() => {}}/>);
    expect(home).not.toContain('href="/site/extra"');
    // Capture reads its own list, so the button stays when the jobs here did not load.
    expect(renderToStaticMarkup(<HomeView state={{ kind: "failed" }} date="" retry={() => {}}/>)).toContain('href="/site/extra"');
    expect(renderToStaticMarkup(<HomeView state={{ kind: "signedOut" }} date="" retry={() => {}}/>)).toContain('href="/sign-in/operative"');
  });
});
