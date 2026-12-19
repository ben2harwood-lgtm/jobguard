import { expect, test, type Page } from "@playwright/test";

const route = "/v2-mock-price-book";

async function expectLayout(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
  const controls = page.getByRole("main").locator("button, input, select");
  for (const control of await controls.all()) {
    const bounds = await control.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(44);
    expect(bounds?.height).toBeGreaterThanOrEqual(44);
  }
}

if (process.env.JOBGUARD_LOCAL_V2 !== "1") {
  test("Your prices is unavailable outside local V2 practice", async ({ request }) => {
    const response = await request.get(route);
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain("Hang an internal door");
  });
} else {
  test("searches, adds, edits, retires and restores fixture rates", async ({ page, baseURL }, testInfo) => {
    const origin = new URL(route, baseURL).origin;
    const unexpected: string[] = [];
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => {
      const url = new URL(request.url());
      if (request.method() !== "GET" || url.origin !== origin || url.pathname.startsWith("/api/")) {
        unexpected.push(`${request.method()} ${url.href}`);
      }
    });
    // This query opens Sent and fetches messages in the regular designed shell.
    expect((await page.goto(`${route}?panel=sent`))?.status()).toBe(200);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "Your prices" })).toBeVisible();
    await expect(main.getByRole("list", { name: "Carpentry rates" })).toContainText("Hang an internal door");
    await expect(main.getByRole("list", { name: "Carpentry rates" })).toContainText("£87.50 / each");
    await expect(main.getByRole("list", { name: "Decorating rates" })).toContainText("£9.25 / m²");
    await expect(main.getByRole("list", { name: "Plumbing rates" })).toContainText("Replace a basin tap");
    await expect(main.getByRole("listitem").filter({ hasText: "Strip wallpaper" })).toContainText("Retired");
    await expectLayout(page);
    await page.screenshot({ path: testInfo.outputPath("your-prices.png"), fullPage: true, animations: "disabled" });

    const search = main.getByRole("searchbox", { name: "Search rates" });
    await search.fill("  PLUMBING  ");
    await expect(main.getByRole("listitem")).toHaveCount(1);
    await expect(main.getByRole("listitem")).toContainText("Replace a basin tap");
    await search.fill("skirting");
    await expect(main.getByRole("listitem")).toHaveCount(1);
    await expect(main.getByRole("listitem")).toContainText("£14.50 / m");
    await search.fill("no such rate");
    await expect(main.getByRole("heading", { name: "No matching rates" })).toBeVisible();
    await main.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toHaveValue("");

    await main.getByRole("button", { name: "Add rate", exact: true }).click();
    const add = main.getByRole("form", { name: "Add rate" });
    await expect(add.getByLabel("Description")).toBeFocused();
    await expectLayout(page);
    await page.screenshot({ path: testInfo.outputPath("add-rate.png"), fullPage: true, animations: "disabled" });
    await add.getByLabel("Description").fill("Tile a splashback");
    await add.getByLabel("Trade").selectOption("Tiling");
    await add.getByLabel("Unit", { exact: true }).selectOption("m²");
    await add.getByLabel("Price per unit (£)").fill("42.005");
    await add.getByRole("button", { name: "Add rate" }).click();
    await expect(add.getByRole("alert")).toContainText("at most two decimal places");
    await expect(main.getByRole("listitem")).toHaveCount(5);
    await add.getByLabel("Price per unit (£)").fill("42.05");
    await add.getByRole("button", { name: "Add rate" }).click();
    await expect(main.getByRole("status")).toHaveText("Rate added in this preview.");
    await expect(main.getByRole("list", { name: "Tiling rates" })).toContainText("£42.05 / m²");

    await main.getByRole("button", { name: "Edit Tile a splashback" }).click();
    const edit = main.getByRole("form", { name: "Edit rate" });
    await expect(edit.getByLabel("Price per unit (£)")).toHaveValue("42.05");
    await edit.getByLabel("Description").fill("Discard this edit");
    await edit.getByRole("button", { name: "Cancel" }).click();
    await expect(main.getByRole("heading", { name: "Tile a splashback" })).toBeVisible();

    await main.getByRole("button", { name: "Edit Tile a splashback" }).click();
    await edit.getByLabel("Description").fill("Refit a basin splashback");
    await edit.getByLabel("Trade").selectOption("Plumbing");
    await edit.getByLabel("Unit", { exact: true }).selectOption("each");
    await edit.getByLabel("Price per unit (£)").fill("1234.56");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(main.getByRole("list", { name: "Tiling rates" })).toHaveCount(0);
    const row = main.getByRole("list", { name: "Plumbing rates" }).getByRole("listitem").filter({ hasText: "Refit a basin splashback" });
    await expect(row).toContainText("£1,234.56 / each");

    await row.getByRole("button", { name: "Retire Refit a basin splashback" }).click();
    await expect(row).toContainText("Retired");
    await expect(row).toHaveCSS("background-color", "rgb(239, 241, 241)");
    await expect(row.getByRole("button", { name: "Edit Refit a basin splashback" })).toHaveCount(0);
    await row.getByRole("button", { name: "Restore Refit a basin splashback" }).click();
    await expect(row).not.toContainText("Retired");
    await expect(row.getByRole("button", { name: "Edit Refit a basin splashback" })).toBeEnabled();

    await page.reload();
    await expect(main.getByRole("listitem")).toHaveCount(5);
    await expect(main).not.toContainText("Refit a basin splashback");
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("shows an empty price book and recovers from the preview problem", async ({ page }, testInfo) => {
    await page.goto(route);
    const main = page.getByRole("main");
    const preview = main.getByLabel("Preview state");
    await preview.selectOption("Empty price book");
    await expect(main.getByRole("heading", { name: "No rates yet" })).toBeVisible();
    await expect(main.getByRole("button", { name: "Add rate" })).toBeEnabled();
    await expectLayout(page);
    await page.screenshot({ path: testInfo.outputPath("empty.png"), fullPage: true, animations: "disabled" });
    await preview.selectOption("Problem");
    await expect(main.getByRole("alert")).toContainText("No rates changed");
    await expect(main.getByRole("listitem")).toHaveCount(0);
    await expectLayout(page);
    await page.screenshot({ path: testInfo.outputPath("problem.png"), fullPage: true, animations: "disabled" });
    await main.getByRole("button", { name: "Try again" }).click();
    await expect(preview).toHaveValue("Example");
    await expect(main.getByRole("listitem")).toHaveCount(5);
  });
}
