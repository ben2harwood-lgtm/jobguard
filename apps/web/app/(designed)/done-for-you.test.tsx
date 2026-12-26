import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobSummary } from "../lib/contracts";
import { DoneForYouCard, doneForYouDetail, doneForYouHref, doneForYouKey, doneForYouShown, doneForYouText, readDoneForYou, type DoneForYouLine } from "./done-for-you";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

const tenantId = "10000000-0000-4000-8000-000000000001";
const jobId = "11111111-1111-4111-8111-111111111111";
const job = { id: jobId, title: "Hall and stairs", customerLabel: "Mr Okafor", status: "live", siteLabel: "1 Practice Road",
  document: { kind: "quote", reference: "Q-1", delivery: "sent" } } as unknown as JobSummary;
// 09:12 in London in winter is 09:12 UTC.
const line = (over: Partial<DoneForYouLine> = {}): DoneForYouLine => ({ kind: "plan_drafted", jobId, jobTitle: "Hall and stairs",
  count: null, at: "2026-12-22T09:12:00Z", week: null, stage: null, sent: null, ...over });

it("says what the app did, in the design owner's words, with a singular price", () => {
  expect(doneForYouText(line({ kind: "prices_filled", count: 6 }))).toBe("Filled in 6 prices from your price list");
  expect(doneForYouText(line({ kind: "prices_filled", count: 1 }))).toBe("Filled in 1 price from your price list");
  expect(doneForYouText(line())).toBe("Made a first work plan");
  expect(doneForYouText(line({ kind: "stage_due", stage: 2 }))).toBe("Payment stage 2 became due");
  expect(doneForYouText(line({ kind: "stage_due" }))).toBe("A payment stage became due");
  expect(doneForYouText(line({ kind: "friday_drafted", week: "2026-12-21", sent: false }))).toBe("Wrote the Friday update for the week of 21 December");
  expect(doneForYouText(line({ kind: "friday_drafted", week: null }))).toBe("Wrote a Friday update");
});

// Outside review P1: after a switch to another firm or session, the last firm's rows are not shown for a moment, even
// while the new read is still out (or never answers).
it("shows rows only for the firm and page session they were read under", () => {
  const read = { key: doneForYouKey(tenantId, "page-a"), items: [line()] };
  expect(doneForYouShown(read, tenantId, "page-a")).toEqual([line()]);
  expect(doneForYouShown(read, tenantId, "page-b")).toBeNull();
  expect(doneForYouShown(read, "20000000-0000-4000-8000-000000000002", "page-a")).toBeNull();
  expect(doneForYouShown(read, tenantId, undefined)).toBeNull();
  expect(doneForYouShown(null, tenantId, "page-a")).toBeNull();
});

it("names the customer, job and London time, and an update stays Not sent until it is sent", () => {
  expect(doneForYouDetail(line(), job)).toBe("Mr Okafor, Hall and stairs · 09:12");
  expect(doneForYouDetail(line({ at: "2026-07-01T15:00:00Z" }), job)).toBe("Mr Okafor, Hall and stairs · 16:00");
  expect(doneForYouDetail(line({ kind: "friday_drafted", sent: false }), job)).toBe("Mr Okafor, Hall and stairs · 09:12 · Not sent");
  expect(doneForYouDetail(line({ kind: "friday_drafted", sent: true }), job)).toBe("Mr Okafor, Hall and stairs · 09:12");
  // Before the job list loads, the line's own title stands alone.
  expect(doneForYouDetail(line(), undefined)).toBe("Hall and stairs · 09:12");
  expect(doneForYouDetail(line(), { ...job, customerLabel: "Unknown" })).toMatch(/^(Unknown, )?Hall and stairs · 09:12$/u);
});

it("each row opens the thing itself, not just the job", () => {
  expect(doneForYouHref(line({ kind: "prices_filled", count: 2 }))).toBe(`/jobs/${jobId}/work#quote`);
  expect(doneForYouHref(line())).toBe(`/jobs/${jobId}/work#work-plan`);
  expect(doneForYouHref(line({ kind: "stage_due", stage: 1 }))).toBe(`/jobs/${jobId}/money#payment-schedule-heading`);
  expect(doneForYouHref(line({ kind: "friday_drafted" }))).toBe(`/jobs/${jobId}/friday-update`);
});

it("is left out while loading, when the read failed and when there is nothing", () => {
  for (const items of [null, []]) expect(renderToStaticMarkup(<DoneForYouCard items={items} jobs={[job]}/>)).toBe("");
});

it("shows at most four rows, newest first as read, then See all", () => {
  const items = Array.from({ length: 6 }, (_, index) => line({ at: `2026-12-22T1${5 - index}:00:00Z` }));
  const html = renderToStaticMarkup(<DoneForYouCard items={items} jobs={[job]}/>);
  expect(html.match(/<li>/gu)).toHaveLength(4);
  expect(html).toContain("Done for you today");
  expect(html).toContain("See all 6");
  expect(html.indexOf("15:00")).toBeLessThan(html.indexOf("14:00"));
  const one = renderToStaticMarkup(<DoneForYouCard items={[line()]} jobs={[job]}/>);
  expect(one).not.toContain("See all");
});

it("shows no money, no count in the heading and asks the builder for nothing", () => {
  const items: DoneForYouLine[] = [line({ kind: "prices_filled", count: 6 }), line(), line({ kind: "stage_due", stage: 2 }), line({ kind: "friday_drafted", sent: false })];
  const html = renderToStaticMarkup(<DoneForYouCard items={items} jobs={[job]}/>);
  expect(html).not.toMatch(/£|pence|GBP|invoice|bill/iu);
  expect(html).toMatch(/<h2[^>]*>Done for you today<\/h2>/u);
});

it("reads only for its own workspace, and treats any failure as nothing to show", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await readDoneForYou(undefined, tenantId)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ tenantId, items: [line()] }), { status: 200 }));
  expect(await readDoneForYou("page", tenantId)).toEqual([line()]);
  expect(fetch.mock.calls[0]![0]).toBe(`/api/done-for-you?tenantId=${tenantId}`);
  expect(fetch.mock.calls[0]![1].headers).toEqual({ "x-jobguard-page-session": "page" });
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ tenantId: "10000000-0000-4000-8000-000000000002", items: [line()] }), { status: 200 }));
  expect(await readDoneForYou("page", tenantId)).toBeNull();
  for (const status of [401, 409, 503]) {
    fetch.mockResolvedValueOnce(new Response("{}", { status }));
    expect(await readDoneForYou("page", tenantId)).toBeNull();
  }
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ tenantId, items: [{ ...line(), kind: "final_check" }] }), { status: 200 }));
  expect(await readDoneForYou("page", tenantId)).toBeNull();
  fetch.mockRejectedValueOnce(new Error("offline"));
  expect(await readDoneForYou("page", tenantId)).toBeNull();
});
