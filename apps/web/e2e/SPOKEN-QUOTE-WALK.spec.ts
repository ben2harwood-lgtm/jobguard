import { expect, test, type Page } from "@playwright/test";
import { draftSaveAndReopen, openNewJob, pinnedFixture, speechRequests, type Row } from "./helpers/spoken-quote-journey";

// #1179 acceptance: one spoken walk through the house without touching the screen between rooms. The builder names the
// kitchen, moves to the hall and comes back to the kitchen. Words arrive as the on-device recogniser gives them (lower
// case, no punctuation), as three final results, one per stretch of speech between pauses. Expected: three rows, never
// a row for a room change, each in its room with its spoken price, £380 net, and the same after saving, reloading and
// reopening the job. Runs in the desktop and mobile-360 projects.
test.setTimeout(300_000);
const dir = "e2e/fixtures/spoken-quote";

const cases: { name: string; file: string; sha256: string; stretches: [string, string]; rows: Row[]; before: string; check: (page: Page) => Promise<void> }[] = [
  {
    name: "the words as said",
    file: "6-kitchen-hall-kitchen.txt", sha256: "66338609f56a3dc9f8f384cb54532de4391c68e58ec3390f9b6772050d402555",
    stretches: ["now the hall", "back in the kitchen"],
    rows: [
      // Grouped by room on the review: the kitchen's two rows, then the hall's.
      { description: "fit four new door handles", quantity: "4", unit: "new door handles", price: "30.00" },
      { description: "seal the worktop", quantity: "1", unit: "item", price: "60.00" },
      { description: "skim the ceiling", quantity: "1", unit: "item", price: "200.00" },
    ],
    before: "Total so far £380.00 · complete",
    check: async page => { await expect(page.getByTestId("room-total")).toHaveText(["£180.00", "£200.00"]); },
  },
  {
    // The Mac's offline run of #1179's continuous.wav through the bundled recogniser, word for word: "for" for "four",
    // "whole" for "hall", "fell" for "for" and "workshop" for "worktop". Pauses at 5.4 s and 10.2 s.
    name: "the on-device recogniser's words",
    file: "7-kitchen-hall-kitchen-heard.txt", sha256: "7c82028a1e03ae0e9e8beb27152e045b7b6c7e7bfd31dc10f91690911468d592",
    stretches: ["walking into the whole", "back in the kitchen"],
    rows: [
      // The count was not heard, so it is asked and left blank: the builder types 4 and the total reaches £380.
      { description: "fit for door handles and", quantity: "", unit: "item", price: "30.00", fillQuantity: "4" },
      { description: "seal the workshop", quantity: "1", unit: "item", price: "60.00" },
      { description: "paint the ceiling fell", quantity: "1", unit: "item", price: "200.00" },
    ],
    before: "Total so far £260.00 · incomplete: 1 row needs a price",
    check: async page => { await expect(page.getByText(/read as the hall/u)).toBeVisible(); },
  },
];

for (const example of cases) test(`a spoken walk from the kitchen to the hall and back saves £380 and reopens unchanged: ${example.name}`, async ({ page }) => {
  const words = pinnedFixture(`${dir}/${example.file}`, example.sha256).toString("utf8");
  // Split where the speaker paused between rooms: the recogniser sends one final result per stretch.
  const [second, third] = example.stretches.map(start => words.indexOf(start));
  const stretches = [words.slice(0, second! - 1), words.slice(second, third! - 1), words.slice(third)];
  expect(stretches.join(" ")).toBe(words);
  await page.addInitScript(parts => {
    (window as any).__JOBGUARD_SPEECH_ADAPTER__ = {
      configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
      available: async () => "installed", install: async () => true,
      start(callbacks: any) {
        queueMicrotask(() => parts.forEach((part: string, i: number) => callbacks.final(part, `walk-${i}`)));
        return { stop() { callbacks.end(); }, cancel() { callbacks.end(); } };
      },
    };
  }, stretches);
  const requests = speechRequests(page);
  await openNewJob(page);
  await page.getByRole("button", { name: "Talk through a quote", exact: true }).click();
  await page.getByRole("button", { name: "Stop listening", exact: true }).click();
  await expect(page.getByLabel("Words to review")).toHaveValue(words);
  await page.getByRole("button", { name: "Use these words", exact: true }).click();
  const capture = await draftSaveAndReopen(page, {
    words, rows: example.rows, before: example.before, after: "Total so far £380.00 · complete", net: "GBP 380.00",
    shot: `SPOKEN-QUOTE-WALK-${test.info().project.name}-${example.file.replace(/\.txt$/u, "")}`,
    // Two rooms, not three: going back to the kitchen reopens it, and no room change became a row.
    beforeSave: async () => {
      await expect(page.locator(".room-head h2")).toHaveText(["Kitchen", "Hall"]);
      await example.check(page);
    },
  });
  expect(capture.source.kind).toBe("browser_local_transcript");
  expect(requests).toEqual([]);
});
