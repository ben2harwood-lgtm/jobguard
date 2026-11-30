import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const route = "/v2-mock-prices";
const practice = "Practice sandbox — synthetic data; nothing is sent or charged";
const states = ["Example", "Empty", "Problem", "Saving failed"];
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-");

async function checkPage(page: Page) {
  const content = page.getByTestId("screen-content");
  for (const button of await content.getByRole("button").all()) {
    const bounds = await button.boundingBox();
    expect(bounds?.height).toBeGreaterThanOrEqual(44);
    expect(bounds?.width).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}
async function shot(page: Page, name: string) {
  await page.screenshot({ path: resolve(__dirname, "artifacts/v2-mock-prices", `${name}-${page.viewportSize()!.width}.png`), fullPage: true, animations: "disabled" });
}

if (process.env.JOBGUARD_LOCAL_V2 !== "1") {
  test("Your prices mock-up is 404 without the local V2 flag", async ({ request }) => {
    const response = await request.get(route);
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain("Your prices mock-up");
  });
} else {
  test.beforeEach(async ({ request }) => {
    const response = await request.post("/__nextjs_disable_dev_indicator");
    expect(response.status()).toBe(204);
  });

  test("Your prices: every state, then add, change, search and stop using a price", async ({ page }) => {
    test.setTimeout(180_000);
    const outbound: string[] = [], mutations: string[] = [], errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => {
      const url = new URL(request.url());
      if (["http:", "https:"].includes(url.protocol) && url.origin !== new URL(page.url()).origin && page.url() !== "about:blank") outbound.push(request.url());
      if (request.method() !== "GET" || url.pathname.startsWith("/api/")) mutations.push(request.url());
    });
    expect((await page.goto(route))?.status()).toBe(200);
    const main = page.getByRole("main"), content = page.getByTestId("screen-content");

    for (const view of states) {
      await page.getByLabel("Preview state").selectOption(view);
      await expect(main).toContainText(practice);
      if (view === "Empty") await expect(content.getByRole("heading", { name: "No prices yet" })).toBeVisible();
      if (view === "Problem") await expect(content.getByRole("alert")).toContainText("Nothing was changed");
      if (view === "Example") {
        await expect(content.getByTestId("rate-row")).toHaveCount(9);
        await expect(content.getByRole("heading", { name: "Electrics" })).toBeVisible();
        await expect(content).toContainText("£18.00 cost + 20% = £21.60 per bag");
        await expect(content.getByTestId("price-example")).toHaveCount(5);
      }
      await checkPage(page);
      await shot(page, slug(view));
    }

    await page.getByLabel("Preview state").selectOption("Example");
    await content.getByLabel("Search your prices").fill("socket");
    await expect(content.getByTestId("rate-row")).toHaveCount(1);
    await content.getByLabel("Search your prices").fill("zzz");
    await expect(content.getByRole("heading", { name: "Nothing matches “zzz”" })).toBeVisible();
    await shot(page, "search-no-match");
    await content.getByLabel("Search your prices").fill("");

    await content.getByRole("button", { name: "Add a price", exact: true }).click();
    await content.getByRole("radio", { name: /Labour/ }).check();
    await content.getByRole("button", { name: "Add this price" }).click();
    await expect(content.getByRole("alert")).toContainText("Give the price a name");
    await checkPage(page);
    await shot(page, "add-problems");
    await content.getByRole("combobox", { name: /^Trade/ }).selectOption("Plastering");
    await content.getByLabel("Name", { exact: true }).fill("Plasterer");
    await content.getByLabel("Price (£)", { exact: true }).fill("230");
    await content.getByRole("button", { name: "Add this price" }).click();
    await expect(content.getByRole("status")).toContainText("Added “Plasterer”");
    await expect(content.getByRole("heading", { name: "Plastering" })).toBeVisible();
    await expect(content).toContainText("£230.00 a day");

    await content.getByRole("button", { name: "Change Double socket" }).click();
    await content.getByLabel("Price (£)", { exact: true }).fill("70");
    await content.getByRole("button", { name: "Keep the change" }).click();
    await expect(content).toContainText("£70.00 each");
    await expect(content.getByRole("status")).toContainText("quotes already sent keep the old price");
    const earlier = content.getByTestId("rate-row").filter({ hasText: "Double socket" }).getByTestId("earlier-prices");
    await earlier.getByText(/Earlier prices \(2\)/).click();
    await expect(earlier).toContainText("£65.00 each · kept for quotes that used it");

    await content.getByRole("button", { name: "Stop using Downlight" }).click();
    await expect(content.getByRole("dialog", { name: "Stop using Downlight" })).toBeVisible();
    await shot(page, "stop-using");
    await content.getByRole("button", { name: "Stop using it" }).click();
    await expect(content).toContainText("Prices you stopped using (2)");
    await checkPage(page);
    await shot(page, "after-changes");

    await page.getByLabel("Preview state").selectOption("Saving failed");
    await content.getByRole("button", { name: "Add a price", exact: true }).click();
    await content.getByLabel("Name", { exact: true }).fill("Back box");
    await content.getByLabel("Price (£)", { exact: true }).fill("4");
    await content.getByRole("button", { name: "Add this price" }).click();
    await expect(content.getByRole("alert")).toContainText("could not be kept. Nothing was changed");

    expect(mutations).toEqual([]);
    expect(outbound).toEqual([]);
    expect(errors).toEqual([]);
  });
}
