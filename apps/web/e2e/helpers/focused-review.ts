import { expect, type Page } from "@playwright/test";

/**
 * V2-SQ-N: "Check and edit my draft" on the designed New job opens the itemised quote on its own
 * (/jobs/{id}/review). Specs written for the Work page call this straight after that click: it only follows
 * "Open the full job" when the focused screen is showing, and asserts nothing about the review or the Work page.
 */
export async function openFullJobIfFocused(page: Page) {
  await page.waitForURL(url => /\/jobs\/[0-9a-f-]{36}(\/|$)/u.test(url.pathname), { timeout: 30_000 });
  if (!new URL(page.url()).pathname.endsWith("/review")) return;
  await expect(page.getByTestId("focused-review")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("link", { name: "Open the full job", exact: true }).click();
  await page.waitForURL(url => url.pathname.endsWith("/work"), { timeout: 30_000 });
}
