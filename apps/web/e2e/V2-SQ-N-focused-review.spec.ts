import { expect, test, type Page } from "@playwright/test";

// V2-SQ-N: from the designed New job screen, "Check and edit my draft" opens the itemised quote on its own:
// room headings and priced rows on the first screen, no other job sections, a price edit kept after save and
// reload. Runs in the mobile-360 and desktop projects.
test.setTimeout(120_000);
const words = "Three rooms. In the kitchen fit new units £2,000.00. In the bathroom tile the floor £500.00. In the hallway paint the walls £600.00";

async function signIn(page: Page) {
  expect((await page.request.post("/api/session")).ok()).toBe(true);
}

test("the draft opens the itemised quote by room, with nothing else on the screen, and a saved price is kept", async ({ page }) => {
  await signIn(page);
  await page.goto("/jobs/new");
  await page.getByLabel("Work details").fill(words);
  await page.getByRole("button", { name: "Make my draft", exact: true }).click();
  // The draft panel lists the lines under their rooms, in the review screen's order.
  const draft = page.getByTestId("draft-rooms");
  await expect(draft.getByRole("heading", { level: 3 })).toHaveText(["Kitchen", "Bathroom", "Hallway"], { timeout: 30_000 });
  await page.getByRole("button", { name: "Check and edit my draft", exact: true }).click();

  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/review$/u, { timeout: 30_000 });
  const heading = page.getByRole("heading", { name: "Check the work items" });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".room-head h2")).toHaveText(["Kitchen", "Bathroom", "Hallway"]);
  // The itemised quote starts on the first screen, without scrolling past any other section.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const top = (await heading.boundingBox())!.y, viewport = page.viewportSize()!.height;
  expect(top).toBeLessThan(viewport);
  for (const other of ["Proof of the work", "Keep the work ready", "Customer and site", "Materials", "Purchase orders"])
    await expect(page.getByRole("heading", { name: other, exact: true })).toHaveCount(0);
  await expect(page.getByTestId("focused-review-total-top")).toContainText("Total so far £3,100.00 · incomplete");
  await expect(page.getByTestId("focused-review-total-top")).toContainText(/\d+ rows to check/u);

  // "Move to…" on an early row opens the app's bottom sheet in view (the review keeps its own styles here).
  await page.getByRole("button", { name: "Move tile the floor", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Move tile the floor" });
  await expect(sheet).toBeInViewport();
  expect(await sheet.evaluate(node => getComputedStyle(node).position)).toBe("fixed");
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();

  await page.getByLabel("Price tile the floor").fill("550");
  // The review's own total line is hidden here (it says "complete" once every row is priced); the two summaries
  // follow the edit before any save and say it is unsaved.
  await expect(page.getByTestId("running-total")).toBeHidden();
  await expect(page.getByTestId("focused-review-total-top")).toContainText("unsaved changes");
  // Both summaries follow the edit before any save.
  for (const where of ["top", "bottom"]) await expect(page.getByTestId(`focused-review-total-${where}`)).toContainText("Total so far £3,150.00");
  // The phone touch-target rule (as walkButtonsTall): every button, plus this screen's own links and summary.
  const heights = await page.locator("[data-testid=focused-review] button:visible, [data-testid=focused-review-links] a:visible, #focused-review-words > summary").evaluateAll(controls => controls.map(control => [control.textContent?.trim(), control.getBoundingClientRect().height] as const));
  for (const [name, height] of heights) expect(height, `${name} is under 44 px`).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `test-results/V2-SQ-N-focused-review-${test.info().project.name}.png`, fullPage: true });

  const saved = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review" }).click();
  expect((await saved).status()).toBe(200);
  await expect(page).toHaveURL(/\/review$/u);
  await page.reload();
  await expect(page.getByLabel("Price tile the floor")).toHaveValue("550.00", { timeout: 30_000 });
  await expect(page.getByTestId("focused-review-total-top")).toContainText("Total so far £3,150.00");
  await expect(page.getByTestId("focused-review-total-bottom")).toContainText("Every row has a price");
  await expect(page.getByRole("link", { name: "Open the full job", exact: true })).toHaveAttribute("href", /\/jobs\/[0-9a-f-]{36}\/work$/u);

  // Browser Back and Forward between app routes cannot drop an unsaved edit: from a clean review, open Jobs, come
  // Back, edit a price, then Forward stays here with the edit; Back stays too and says to save first.
  const tilePrice = page.getByLabel("Price tile the floor");
  await page.locator(".rr-app button:visible", { hasText: /^Jobs$/u }).first().click();
  await expect(page).toHaveURL(/\/jobs$/u, { timeout: 30_000 });
  await page.goBack();
  await expect(tilePrice).toHaveValue("550.00", { timeout: 30_000 });
  await tilePrice.fill("560");
  await expect(page.getByTestId("focused-review-total-top")).toContainText("unsaved changes");
  await page.goForward();
  await expect(page).toHaveURL(/\/review$/u);
  await expect(tilePrice).toHaveValue("560");
  await page.goBack();
  await expect(page).toHaveURL(/\/review$/u);
  await expect(tilePrice).toHaveValue("560");
  await expect(page.getByRole("alert").filter({ hasText: "You have unsaved changes" })).toBeVisible();
  await tilePrice.fill("550.00");
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");

  // "See the original words" opens the saved words rather than only scrolling to them.
  await page.getByRole("link", { name: "See the original words", exact: true }).click();
  await expect(page.locator("#focused-review-words")).toHaveAttribute("open", "");

  // The summaries say "complete" only when the saved review passes Confirm scope's own rule and nothing is unsaved.
  const lines = page.locator(".review-line");
  for (let i = 0; i < await lines.count(); i++) await lines.nth(i).getByRole("button", { name: /^Accept /u }).click();
  const answers = page.getByRole("textbox", { name: /^Answer /u });
  expect(await answers.count()).toBeGreaterThan(0);
  await expect(page.getByTestId("focused-review-total-top")).toContainText("· incomplete");
  await expect(page.getByTestId("focused-review-total-top")).toContainText(/\d+ questions? to answer/u);
  for (let i = 0; i < await answers.count(); i++) await answers.nth(i).fill("Builder removes the waste in this practice job.");
  // Everything chosen and answered, but not saved yet: still incomplete, and it says so.
  await expect(page.getByTestId("focused-review-total-top")).toContainText("· incomplete");
  await expect(page.getByTestId("focused-review-total-top")).toContainText("unsaved changes");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  for (const where of ["top", "bottom"]) {
    await expect(page.getByTestId(`focused-review-total-${where}`)).toContainText("Total so far £3,150.00 · complete");
    await expect(page.getByTestId(`focused-review-total-${where}`)).not.toContainText(/to check|to answer|unsaved/u);
  }
  // An accepted row with no unit fails Confirm scope's rule, so once saved the summaries say incomplete.
  const unit = lines.first().getByRole("textbox", { name: /^Unit /u });
  const kept = await unit.inputValue();
  await unit.fill("");
  // The editor is locked while a save is in flight, so wait for each save to finish before typing again.
  const emptied = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  await emptied;
  for (const where of ["top", "bottom"]) await expect(page.getByTestId(`focused-review-total-${where}`)).toContainText("· incomplete");
  await expect(unit).toBeEditable();
  await unit.fill(kept);
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  await expect(page.getByTestId("focused-review-total-top")).toContainText("· complete");

  // A one-price room amount typed but not applied is unsaved: Save review and Open the full job both stay and say so,
  // and going back to itemised clears it.
  await page.getByRole("radio", { name: "One price for the room" }).first().check();
  await page.getByLabel(/^Room price /u).first().fill("900");
  await expect(page.getByTestId("focused-review-total-top")).toContainText("unsaved changes");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "room price above is not applied" })).toBeVisible();
  await page.getByRole("link", { name: "Open the full job", exact: true }).click();
  await expect(page).toHaveURL(/\/review(#focused-review-words)?$/u);
  await page.getByRole("radio", { name: "Itemised" }).first().check();
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");

  // Open the full job with an unsaved price: the screen stays, keeps the price, saves nothing and says to save first.
  await page.getByLabel("Price tile the floor").fill("575");
  await expect(page.getByTestId("focused-review-total-top")).toContainText("unsaved changes");
  const posts: string[] = [];
  page.on("request", r => { if (r.method() === "POST") posts.push(r.url()); });
  await page.getByRole("link", { name: "Open the full job", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "You have unsaved changes" })).toHaveText("You have unsaved changes. Press Save review first, then open the full job.");
  // Still on the focused screen (the "See the original words" link above left its #anchor).
  await expect(page).toHaveURL(/\/review(#focused-review-words)?$/u);
  await expect(page.getByLabel("Price tile the floor")).toHaveValue("575");
  // The app's own navigation (the rail on desktop, the bottom bar on a phone) is held too.
  await page.locator(".rr-app button:visible", { hasText: /^Jobs$/u }).first().click();
  await expect(page).toHaveURL(/\/review(#focused-review-words)?$/u);
  await expect(page.getByLabel("Price tile the floor")).toHaveValue("575");
  // So is the header's bell, which opens Things needing attention.
  const bell = page.getByRole("button", { name: "Things needing attention", exact: true });
  if (await bell.isVisible()) {
    await bell.click();
    await expect(page).toHaveURL(/\/review(#focused-review-words)?$/u);
    await expect(page.getByLabel("Price tile the floor")).toHaveValue("575");
  }
  // A price the review cannot read is never saved as no price: the review disables Save review and Confirm scope
  // while it shows the problem (desktop P2 on 80a2df11), and nothing is sent.
  await page.getByLabel("Price tile the floor").fill("12,50");
  await expect(page.getByRole("alert").filter({ hasText: "Check the price for tile the floor" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save review", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Confirm scope", exact: true })).toBeDisabled();
  await page.getByLabel("Price tile the floor").fill("575");
  expect(posts).toEqual([]);
  // Saved, it opens the full job, which shows the price.
  const saving = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  expect((await saving).status()).toBe(200);
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  await page.getByRole("link", { name: "Open the full job", exact: true }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/work$/u, { timeout: 30_000 });
  await expect(page.getByLabel("Price tile the floor")).toHaveValue("575.00", { timeout: 30_000 });
  await page.goBack();
  await expect(page.getByTestId("focused-review")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Price tile the floor")).toHaveValue("575.00", { timeout: 30_000 });

  // An applied room price, once saved, shows in the room price box again; it is saved, so nothing holds Confirm scope.
  await page.getByRole("radio", { name: "One price for the room" }).last().check();
  await page.getByLabel(/^Room price /u).last().fill("900");
  await page.getByRole("button", { name: /^Set one price/u }).last().click();
  // Desktop P1s on d9c6d85a and 99b31afc: the box changed while the dialog is open. Apply one price is refused, so the
  // dialog's £900 is never applied while the box shows £950, and Confirm scope pressed straight away is stopped too,
  // with nothing sent.
  let roomPosts = 0;
  const countRoomPost = (r: import("@playwright/test").Request) => { if (r.url().endsWith("/review") && r.method() === "POST") roomPosts++; };
  page.on("request", countRoomPost);
  await page.getByLabel(/^Room price /u).last().fill("950");
  await page.getByRole("dialog", { name: /^One price for / }).getByRole("button", { name: "Apply one price", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The room price was changed after it was checked." })).toBeVisible();
  await expect(page.getByRole("dialog", { name: /^One price for / })).toContainText("£900.00 for");
  await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "A room price above is not applied yet." })).toBeVisible();
  await expect(page).toHaveURL(/\/review$/u);
  expect(roomPosts).toBe(0);
  page.off("request", countRoomPost);
  const totalPence = async () => {
    const pounds = (await page.getByTestId("focused-review-total-top").textContent())?.match(/Total so far £([\d,]+\.\d{2})/u)?.[1];
    return Math.round(Number(pounds?.replaceAll(",", "")) * 100);
  };
  // Cancel, then apply the £950 the box shows and save: £950 is kept, after a reload too, with nothing unsaved.
  await page.getByRole("dialog", { name: /^One price for / }).getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: /^Set one price/u }).last().click();
  await expect(page.getByRole("dialog", { name: /^One price for / })).toContainText("£950.00 for");
  await page.getByRole("dialog", { name: /^One price for / }).getByRole("button", { name: "Apply one price", exact: true }).click();
  const roomSaved = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  expect((await roomSaved).status()).toBe(200);
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  await expect(page.getByRole("alert").filter({ hasText: "room price above is not applied" })).toHaveCount(0);
  // Codex P1 on 0825c07b: a row quantity changed after the room price was applied and saved (no reload) means that
  // price no longer stands, so Confirm scope is stopped and nothing is sent until it is applied again.
  await page.getByRole("radio", { name: "Itemised" }).last().check();
  const quantity = page.getByLabel(/^Quantity /u).last();
  const keptQuantity = await quantity.inputValue();
  await quantity.fill(String(Number(keptQuantity) * 2));
  await page.getByRole("radio", { name: "One price for the room" }).last().check();
  page.on("request", countRoomPost);
  await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "A room price above is not applied yet." })).toBeVisible();
  await expect(page).toHaveURL(/\/review$/u);
  expect(roomPosts).toBe(0);
  page.off("request", countRoomPost);
  await page.getByRole("radio", { name: "Itemised" }).last().check();
  await quantity.fill(keptQuantity);
  await page.getByRole("radio", { name: "One price for the room" }).last().check();
  await page.getByRole("button", { name: /^Set one price/u }).last().click();
  await page.getByRole("dialog", { name: /^One price for / }).getByRole("button", { name: "Apply one price", exact: true }).click();
  const reapplied = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  expect((await reapplied).status()).toBe(200);
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  // Desktop P1 on 80a2df11: renaming a room whose one price is applied and saved keeps that price under the new
  // name, so Save review goes through; and renaming it back does too.
  const pricedRoom = (await page.getByTestId("room-group").last().getAttribute("aria-label")) ?? "";
  expect(pricedRoom).not.toBe("");
  for (const [from, to] of [[pricedRoom, "Utility room"], ["Utility room", pricedRoom]] as const) {
    const group = page.locator("section.room-group").filter({ has: page.getByRole("heading", { name: from, exact: true }) });
    await group.locator("details.room-tools > summary").click();
    await group.getByLabel(`Rename ${from}`, { exact: true }).fill(to);
    await group.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(page.getByRole("heading", { name: to, exact: true })).toBeVisible();
    const renamed = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save review", exact: true }).click();
    expect((await renamed).status()).toBe(200);
    await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
    await expect(page.getByRole("alert").filter({ hasText: /changed after its one price|not applied yet/u })).toHaveCount(0);
  }
  // Desktop P1s on fb969d3c: the rows a one price covers can't change under it. A quantity edited while Undo still
  // shows (the room price box is hidden), or a row moved into the room after it is saved, stops Confirm scope with
  // nothing sent; Undo, or putting the row back, clears it.
  const stalePrice = page.getByRole("alert").filter({ hasText: "The rows in Hallway changed after its one price was applied." });
  const applyHallway = async () => {
    await page.getByRole("radio", { name: "One price for the room" }).last().check();
    await page.getByRole("button", { name: /^Set one price/u }).last().click();
    await page.getByRole("dialog", { name: /^One price for / }).getByRole("button", { name: "Apply one price", exact: true }).click();
  };
  await applyHallway();
  await expect(page.getByRole("button", { name: "Undo one price for Hallway", exact: true })).toBeVisible();
  const merged = page.getByLabel(/^Quantity /u).last();
  const mergedQuantity = await merged.inputValue();
  await merged.fill(String(Number(mergedQuantity) * 2));
  page.on("request", countRoomPost);
  await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
  await expect(stalePrice).toBeVisible();
  await expect(page).toHaveURL(/\/review$/u);
  expect(roomPosts).toBe(0);
  page.off("request", countRoomPost);
  await page.getByRole("button", { name: "Undo one price for Hallway", exact: true }).click();
  await applyHallway();
  const hallwaySaved = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  expect((await hallwaySaved).status()).toBe(200);
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  await page.getByRole("button", { name: "Move tile the floor", exact: true }).click();
  await page.getByRole("dialog", { name: "Move tile the floor" }).getByRole("button", { name: "Hallway", exact: true }).click();
  page.on("request", countRoomPost);
  await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
  await expect(stalePrice).toBeVisible();
  await expect(page).toHaveURL(/\/review$/u);
  expect(roomPosts).toBe(0);
  page.off("request", countRoomPost);
  await page.getByRole("button", { name: "Move tile the floor", exact: true }).click();
  // Bathroom emptied, so the row goes back as a new room of that name.
  await page.getByRole("dialog", { name: "Move tile the floor" }).getByLabel("New room name").fill("Bathroom");
  await page.getByRole("dialog", { name: "Move tile the floor" }).getByRole("button", { name: "Move to new room", exact: true }).click();
  await expect(stalePrice).toHaveCount(0);
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  // Desktop P1s on 60a9014e. Hallway saved as Itemised with a row moved in keeps the rows of its last Apply one price,
  // so switching back to One price can't let the £950 cover the extra row. And a row the price absorbed, accepted
  // again after Apply one price, changes what the price covers too.
  const hallway = page.getByRole("region", { name: "Hallway", exact: true });
  const moveTile = async (to: string) => {
    await page.getByRole("button", { name: "Move tile the floor", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Move tile the floor" });
    if (to === "Hallway") await sheet.getByRole("button", { name: to, exact: true }).click();
    else { await sheet.getByLabel("New room name").fill(to); await sheet.getByRole("button", { name: "Move to new room", exact: true }).click(); }
  };
  const saveNow = async () => {
    const saved = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save review", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  };
  const confirmStopped = async () => {
    page.on("request", countRoomPost);
    await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
    await expect(stalePrice).toBeVisible();
    await expect(page).toHaveURL(/\/review$/u);
    expect(roomPosts).toBe(0);
    page.off("request", countRoomPost);
  };
  await hallway.getByRole("radio", { name: "Itemised" }).check();
  await moveTile("Hallway");
  await saveNow();
  await hallway.getByRole("radio", { name: "One price for the room" }).check();
  await confirmStopped();
  await hallway.getByRole("button", { name: /^Set one price/u }).click();
  await page.getByRole("dialog", { name: "One price for Hallway" }).getByRole("button", { name: "Apply one price", exact: true }).click();
  await expect(page.getByRole("button", { name: "Undo one price for Hallway", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Accept tile the floor", exact: true }).click();
  await confirmStopped();
  await page.getByRole("button", { name: "Undo one price for Hallway", exact: true }).click();
  await moveTile("Bathroom");
  await saveNow();
  await expect(stalePrice).toHaveCount(0);
  const totalAt950 = await totalPence();
  await page.reload();
  await expect(page.getByTestId("focused-review")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("focused-review-total-top")).toContainText("Total so far", { timeout: 30_000 });
  expect(await totalPence()).toBe(totalAt950);
  await expect(page.getByTestId("focused-review-total-top")).not.toContainText("unsaved changes");
  // Desktop P1 on 3134ded1: a one price applied and saved on a one-row room, then that row dismissed. The room stays
  // with no pricing choice and its price covers nothing, so Save review goes through; accepting the row again does too.
  await hallway.getByRole("radio", { name: "One price for the room" }).check();
  await hallway.getByLabel("Room price Hallway", { exact: true }).fill("600");
  await hallway.getByRole("button", { name: /^Set one price/u }).click();
  await page.getByRole("dialog", { name: "One price for Hallway" }).getByRole("button", { name: "Apply one price", exact: true }).click();
  await saveNow();
  await page.getByRole("button", { name: "Dismiss paint the walls", exact: true }).click();
  await expect(hallway.locator("fieldset.room-quote")).toHaveCount(0);
  await saveNow();
  await expect(stalePrice).toHaveCount(0);
  await page.getByRole("button", { name: "Accept paint the walls", exact: true }).click();
  await saveNow();
  await expect(stalePrice).toHaveCount(0);

  // Confirm scope saves, then hands off to the full job's quote, where the customer and site, pricing and the
  // preview live. Nothing is priced on this screen, so no typed rate can be left behind.
  await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/work#quote$/u, { timeout: 30_000 });
  await expect(page.getByTestId("focused-review")).toHaveCount(0);
  await expect(page.getByLabel("Customer name", { exact: true })).toBeVisible({ timeout: 30_000 });
  // The hand-off replaced the confirmed review in history, so Back does not land on a page that only redirects.
  await page.goBack();
  await expect(page).not.toHaveURL(/\/review(#focused-review-words)?$/u);
  await page.goForward();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/work#quote$/u, { timeout: 30_000 });
  // Reopening the focused screen for a confirmed job goes straight to the full job too.
  await page.goto(page.url().replace(/\/work#quote$/u, "/review"));
  await expect(page).toHaveURL(/\/work#quote$/u, { timeout: 30_000 });
});

test("SQ-33: identical work in two rooms keeps the bare question on its own row through reload", async ({ page }) => {
  await signIn(page);
  await page.goto("/jobs/new");
  const main = page.getByRole("main");
  await main.getByLabel("Work details").fill("In the kitchen fit the shelf, £600. In the bathroom fit the shelf, six hundred.");
  await main.getByRole("button", { name: "Make my draft", exact: true }).click();
  await main.getByRole("button", { name: "Check and edit my draft", exact: true }).click();
  await expect(page).toHaveURL(/\/review$/u);
  const prices = main.getByLabel("Price fit the shelf", { exact: true });
  await expect(prices).toHaveCount(2);
  for (const button of await main.getByRole("button", { name: "Accept fit the shelf", exact: true }).all()) await button.click();
  await main.getByLabel(/Answer Confirm disposal/u).fill("Builder");
  const yes = "Yes, £600 is right";
  const answer = main.getByRole("textbox", { name: /Answer You said .*with no pounds/u });
  const button = main.getByRole("button", { name: yes, exact: true });
  const summary = main.getByTestId("focused-review-total-top");
  const saveAndReload = async () => {
    const response = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
    await main.getByRole("button", { name: "Save review", exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(summary).not.toContainText("unsaved changes");
    await page.reload();
    await expect(button).toBeVisible();
  };
  await answer.fill(yes);
  await saveAndReload();
  await expect(answer).toHaveValue(yes);
  await expect(main.locator(".questions p").filter({ hasText: "with no pounds" })).toContainText("Bathroom");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(summary).toContainText("· incomplete");
  await main.getByRole("button", { name: "Confirm scope" }).click();
  await expect(prices.nth(1)).toBeFocused();
  await button.click();
  await expect(summary).toContainText("unsaved changes");
  await saveAndReload();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect(summary).toContainText("· complete");
  await answer.fill("No");
  await prices.nth(1).fill("450");
  await saveAndReload();
  await expect(prices.first()).toHaveValue("600.00");
  await expect(prices.nth(1)).toHaveValue("450.00");
  await expect(summary).toContainText("· complete");
  await main.getByRole("button", { name: "Confirm scope" }).click();
  await expect(page).toHaveURL(/\/work#quote$/u, { timeout: 30_000 });
});
