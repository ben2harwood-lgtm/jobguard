import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { confirmationStale, confirmationVersionLine, type Shown } from "./pilot-quote-send";

// Outside review A9.3: the open confirmation pins version, address AND total, and closes when a later read differs.
const shown: Shown = { revision: 3, recipient: "sam@example.com", totalPence: 100000 };
const view = (over: Record<string, unknown> = {}) => ({ quoteRevision: 3, quoteTotalPence: 100000, customer: { name: "Sam", email: "sam@example.com" }, ...over });

it("names the pinned version and its own total, never a newer read's", () => {
  expect(confirmationVersionLine(shown)).toBe("It sends version 3 of your quote, £1,000.00 in total. If you change it before you tap Send now, nothing is sent and you can check it again.");
  expect(confirmationVersionLine({ ...shown, totalPence: null })).toMatch(/^It sends version 3 of your quote\. /u);
});

it("stays open only while a fresh read matches what it shows", () => {
  expect(confirmationStale(shown, view())).toBe(false);
  expect(confirmationStale(shown, view({ quoteRevision: 4, quoteTotalPence: 150000 }))).toBe(true);
  expect(confirmationStale(shown, view({ quoteTotalPence: 150000 }))).toBe(true);
  expect(confirmationStale(shown, view({ customer: { name: "Sam", email: "new@example.com" } }))).toBe(true);
  expect(confirmationStale(shown, null)).toBe(true);
});

it("the panel draws the version line from the pinned values and closes on a stale read", () => {
  const source = readFileSync(join(process.cwd(), "app/ui/pilot-quote-send.tsx"), "utf8");
  expect(source).toContain("{confirmationVersionLine(shown)}");
  expect(source).not.toMatch(/gbp\(view\.quoteTotalPence\)/u);
  expect(source).toMatch(/confirmationStale\(shown, view\)\) return;\s*setOpen\(false\); setShown\(null\); commandId\.current = null;/u);
});
