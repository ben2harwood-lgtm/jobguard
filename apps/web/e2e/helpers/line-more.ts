import { expect, type Locator, type Page } from "@playwright/test";

/**
 * CW-08: on the designed check screen a row's wording, unit, trade, room, Merge, Split and Dismiss sit under its own
 * "More". Opens that More for the row named `description`. The classic review has no More, so this does nothing there.
 */
export async function openLineMore(scope: Page | Locator, description: string) {
  const more = scope.locator(`details.line-more[data-line=${JSON.stringify(description)}]`);
  if (!(await more.count())) return;
  const first = more.first();
  if (!(await first.evaluate(node => (node as HTMLDetailsElement).open))) await first.locator(":scope > summary").click();
}

/** CW-08: opens every row's More on the designed check screen (for tests that read or edit several rows). */
export async function openAllLineMores(scope: Page | Locator) {
  // Re-query each time: `:not([open])` locators shift as soon as one row opens, so a snapshot of nth() handles goes stale.
  const closed = scope.locator("details.line-more:not([open])");
  for (let left = await closed.count(); left > 0; left -= 1) {
    await closed.first().locator(":scope > summary").click();
    await expect(closed).toHaveCount(left - 1);
  }
}

/** CW-08: opens "Add or combine rows" (Add a room, Merge selected, Add omitted line) on the designed check screen. */
export async function openListMore(scope: Page | Locator) {
  const more = scope.locator("details.list-more");
  if ((await more.count()) && !(await more.first().evaluate(node => (node as HTMLDetailsElement).open))) await more.first().locator(":scope > summary").click();
}
