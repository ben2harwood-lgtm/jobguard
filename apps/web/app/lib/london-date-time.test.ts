import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { londonDateTime } from "./london-date-time";

it("shows UK time, in winter and in summer", () => {
  expect(londonDateTime("2026-12-28T09:28:37.290Z")).toBe("28 Dec 2026, 09:28");
  expect(londonDateTime("2027-06-01T23:30:00.000Z")).toBe("2 Jun 2027, 00:30");
});

it("leaves an unreadable value as it came", () => {
  expect(londonDateTime("not a date")).toBe("not a date");
});

// The walk screen showed the saved time raw. (The quote screen's one is fixed after the quote-link work lands.)
it("the walk list shows no raw saved time", () => {
  const source = readFileSync(join(__dirname, "../(designed)/jobs/[id]/walk/walk.tsx"), "utf8");
  expect(source).not.toContain(">{entry.deviceCapturedAt}<");
});
