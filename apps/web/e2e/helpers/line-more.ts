import type { Locator, Page } from "@playwright/test";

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
  for (const more of await scope.locator("details.line-more:not([open])").all()) await more.locator(":scope > summary").click();
}

/** CW-08: opens "Add or combine rows" (Add a room, Merge selected, Add omitted line) on the designed check screen. */
export async function openListMore(scope: Page | Locator) {
  const more = scope.locator("details.list-more");
  if ((await more.count()) && !(await more.first().evaluate(node => (node as HTMLDetailsElement).open))) await more.first().locator(":scope > summary").click();
}
