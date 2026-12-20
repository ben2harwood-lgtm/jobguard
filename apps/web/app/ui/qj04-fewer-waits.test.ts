import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// QJ-04 (20 Dec). There is no DOM harness in this package, so these pin the wiring, like the QE-01 tests do.
describe("QJ-04: the quote editor and the Tomorrow card make fewer waits", () => {
  it("the quote editor starts its four reads together and applies them in the old order", async () => {
    const editor = await readFile("app/ui/quote-editor.tsx", "utf8");
    const load = editor.slice(editor.indexOf("async function loadQuote()"), editor.indexOf("void loadQuote();"));
    const started = load.indexOf('read("quotes/acceptance")');
    expect(started).toBeGreaterThan(-1);
    // Every read has started before the first await, and nothing else fetches in the load.
    expect(load.indexOf("await")).toBeGreaterThan(started);
    expect(load.match(/fetch\(/gu)).toHaveLength(1);
    const order = ["await quoteRead", "await activationRead", "await deliveryRead", "await acceptanceRead"].map(text => load.indexOf(text));
    expect(order.every(index => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // An unused read's failure is handled, so it never surfaces as an unhandled rejection.
    expect(load).toContain("pending.then(undefined, () => {})");
  });

  it("a swap reads the Tomorrow check once, not once per event it announces", async () => {
    const card = await readFile("app/(designed)/jobs/[id]/work/afternoon-check.tsx", "utf8");
    expect(card).toContain("if (id === jobId && !announcing.current) refresh();");
    const swap = card.slice(card.indexOf("async function swap("), card.indexOf("if (!view && !problem && !planFirst)"));
    expect(swap).toMatch(/announcing\.current = true;\s+try \{\s+for \(const name of \[PLAN_SAVED_EVENT, JOB_SAVED_EVENT\]\) window\.dispatchEvent/u);
    expect(swap).toMatch(/\} finally \{ announcing\.current = false; \}/u);
    expect(swap.match(/refresh\(\)/gu)).toHaveLength(1);
  });
});
