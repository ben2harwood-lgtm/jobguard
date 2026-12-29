import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FinanceHomeView, readFinance, rowWords } from "./finance-home";
import { financeExceptionsV2, financeListV1, financeWork } from "./finance-work";

vi.stubGlobal("React", React);
const item = (state: string, over: Record<string, unknown> = {}) => ({ jobId: "job-1", orderReference: "WO-1", state, balance: null, approvedNetPence: null, onClientOrder: false, ...over });
const list = (items: unknown[], unreadable: unknown[] = []) => financeListV1.parse({ version: "extra-work-list.v1", items, unreadable });
const part = (count: number) => ({ count, more: false, rows: [] });
const exceptions = (n = 0) => financeExceptionsV2.parse({ version: "connector-exceptions.v2", billingHeld: part(0), quarantine: part(n), deliveries: part(0), inboundRejected: part(0), sync: null });
const html = (work: ReturnType<typeof financeWork>) => renderToStaticMarkup(createElement(FinanceHomeView, { work, again: () => undefined })).replaceAll("&#x27;", "'");
const p = (numerator: string, denominator = "1") => ({ numerator, denominator });

describe("DB-E5 finance home", () => {
  it("counts each kind of work once, largest job first, and adds money exactly", () => {
    const work = financeWork(list([
      item("approved_not_exported", { approvedNetPence: 8640 }), item("approved_not_exported", { approvedNetPence: 1 }),
      item("approved_not_exported", { jobId: "job-2", orderReference: "WO-2", approvedNetPence: 900000 }),
      item("exported_not_billed", { approvedNetPence: 500 }),
      item("billed_not_paid", { balance: p("1000", "3"), approvedNetPence: 9999 }), item("part_paid", { balance: p("500", "3") }),
      item("waiting_for_pricing"), item("rejected"),
    ]), exceptions(2));
    expect(work.rows.map(row => [row.kind, row.count, row.money.total, row.money.missing])).toEqual([
      ["bill", 3, { numerator: 908641n, denominator: 1n }, 0], ["invoice", 1, { numerator: 500n, denominator: 1n }, 0], ["payment", 2, { numerator: 500n, denominator: 1n }, 0]]);
    expect(work.rows[0]!.jobs.map(job => [job.reference, job.count])).toEqual([["WO-2", 1], ["WO-1", 2]]);
    const page = html(work);
    expect(page).toContain("4 things to finish.");
    expect(page).toContain("3 approved extras, £9,086.41.");
    expect(page).toContain("2 billed extras worth £5.00 are waiting for a payment.");
    expect(page).toContain("Sort 2 records that didn’t come through");
  });
  it("leaves out work the client put on an order line, but never drops a bill for it", () => {
    const work = financeWork(list([item("approved_not_exported", { onClientOrder: true, approvedNetPence: 100 }),
      item("exported_not_billed", { onClientOrder: true, approvedNetPence: 200 }),
      item("billed_not_paid", { onClientOrder: true, balance: p("100") })]), exceptions());
    expect(work.rows.map(row => row.kind)).toEqual(["payment"]);
  });
  it("never shows an unknown amount as zero or as the whole total", () => {
    const some = financeWork(list([item("approved_not_exported", { approvedNetPence: 5000 }), item("approved_not_exported")]), exceptions());
    expect(rowWords(some.rows[0]!).line).toBe("2 approved extras, at least £50.00.");
    expect(html(some)).toContain("The amount for 1 extra isn’t known.");
    const none = financeWork(list([item("approved_not_exported", { approvedNetPence: null })]), exceptions());
    expect(rowWords(none.rows[0]!).line).toBe("One approved extra.");
    expect(html(none)).toContain("The amount for 1 extra isn’t known.");
    expect(html(none)).not.toContain("£");
  });
  it("has one filled button, on the first row", () => {
    const page = html(financeWork(list([item("approved_not_exported"), item("billed_not_paid", { balance: p("1") })]), exceptions(1)));
    expect(page.match(/class="[^"]*button[^"]*"/g)).toHaveLength(1);
    expect(page.indexOf("Choose a job: Send approved extras to billing")).toBeGreaterThan(0);
  });
  it("says nothing is waiting only when both reads are whole", () => {
    expect(html(financeWork(list([]), exceptions()))).toContain("Nothing is waiting on you.");
    expect(html(financeWork(list([]), "hidden"))).toContain("Nothing is waiting on you.");
    for (const work of [financeWork(list([], [{}]), exceptions()), financeWork(null, exceptions()), financeWork(list([]), null)]) {
      expect(html(work)).not.toContain("Nothing is waiting");
      expect(html(work)).toContain("couldn’t be loaded, so there may be more.");
    }
  });
  it("offers retry for an unknown work state but accepts non-finance work", async () => {
    const page = async (state: string) => {
      const answer = await readFinance(async path => Response.json(String(path).endsWith("extra-work-list")
        ? { version: "extra-work-list.v1", items: [item(state)], unreadable: [] } : exceptions()));
      return html(financeWork(...answer));
    };
    expect(await page("waiting_for_client_approval")).toContain("Nothing is waiting on you.");
    const unknown = await page("new_state");
    expect(unknown).toContain("Try again");
    expect(unknown).not.toContain("Nothing is waiting");
  });
  it("tells a refused, a failed and a malformed read apart", async () => {
    const read = (answers: Record<string, [number, unknown]>) => vi.fn(async (path: string) => { const [status, body] = answers[path]!; return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
    const good = { version: "extra-work-list.v1", items: [], unreadable: [] }, a = "/api/contractor/extra-work-list", b = "/api/contractor/connector-exceptions";
    const refusal = { version: "connector-exception-error.v1", code: "NOT_FOUND", recoverable: false };
    expect(await readFinance(read({ [a]: [200, good], [b]: [404, refusal] }))).toEqual([good, "hidden"]);
    for (const body of [{}, { code: "NOT_FOUND" }, { ...refusal, recoverable: true }, { ...refusal, code: "UNAUTHENTICATED" }]) {
      const answer = await readFinance(read({ [a]: [200, good], [b]: [404, body] }));
      expect(answer).toEqual([good, null]);
      expect(html(financeWork(...answer))).toContain("Try again");
    }
    expect(await readFinance(read({ [a]: [200, good], [b]: [503, {}] }))).toEqual([good, null]);
    expect(await readFinance(read({ [a]: [200, { ...good, items: [{}] }], [b]: [503, {}] }))).toEqual([null, null]);
    expect(await readFinance(vi.fn(async () => { throw new TypeError("offline"); }) as unknown as typeof fetch)).toEqual([null, null]);
  });
});
