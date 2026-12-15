import { createHash } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// V2-SQ-A: a practice send is visible afterwards. Send a practice quote, follow "See it in Sent", see the row,
// open the exact document; a second firm sees none of it.
type Preview = { view: { documentId: string; reference: string; documentVersion: number; contentHash: string } };
const click = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();
// The Sent route answers only for the page's own session: ask /api/session for this browser's binding first, as the page does.
async function readSent(request: APIRequestContext) {
  const { pageSession, tenants } = await (await request.get("/api/session")).json() as { pageSession: string; tenants: { id: string }[] };
  return request.get(`/api/practice-sent?tenantId=${tenants[0]!.id}`, { headers: { "x-jobguard-page-session": pageSession } });
}
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

async function sendPracticeQuote(page: Page, firm: "own" | "shared example" = "own"): Promise<{ jobId: string; preview: Preview }> {
  if (firm === "own") {
    await page.goto("/practice-company");
    await expect(page.getByRole("heading", { name: "Ready for your first job" })).toBeVisible();
  } else {
    // The shared example tenant: every "Look around an example firm" session shares it, so ownership must filter.
    expect((await page.request.post("/api/session")).ok()).toBe(true);
    await page.goto("/classic");
    // The shared example firm opens its quick tour; on a phone it covers "Make my draft", so skip it when it shows.
    const skip = page.getByRole("button", { name: "Skip tour", exact: true });
    if (await skip.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) await skip.click();
  }
  await click(page, "＋ Start a new job");
  await page.getByLabel("Work details").fill("JOB: Fictional Sent list job\nITEM: Protect room | £200.00\nITEM: Paint walls | £300.00");
  await click(page, "Make my draft"); await click(page, "Check and edit my draft");
  await expect(page.getByRole("heading", { name: "Check the work items", exact: true })).toBeVisible();
  const jobId = new URL(page.url()).pathname.split("/").at(-1)!;
  await click(page, "Save customer and site");
  await expect(page.getByTestId("party-customer")).toHaveText("Practice Customer");
  for (const name of ["Protect room", "Paint walls"]) await click(page, `Accept ${name}`);
  const disposal = page.getByLabel(/Answer Confirm disposal/u);
  if (await disposal.count()) await disposal.fill("Builder removes fictional waste");
  await click(page, "Confirm scope"); await click(page, "Price the work");
  await expect(page.locator(".quote-editor")).toHaveAttribute("data-quote-ready", "true");
  await click(page, "Save draft revision");
  await expect(page.getByTestId("quote-revision")).toHaveText("1");
  const response = page.waitForResponse(r => r.url().endsWith("/quotes/preview") && r.request().method() === "POST");
  await click(page, "Preview this quote");
  const result = await response; expect(result.ok(), await result.text()).toBe(true);
  const preview = await result.json() as Preview;
  await click(page, "Simulate sending this quote");
  const notice = page.locator(".quote-notice");
  const sent = "Simulated delivery — nothing real was sent.";
  // The shared example firm queues the send for the deterministic fake worker; run it, as a builder would.
  await expect(notice).toHaveText(new RegExp(`^(?:${sent}|The exact quote is queued only for the deterministic fake worker\\. Nothing was sent\\.)$`, "u"));
  if ((await notice.textContent())?.includes("queued")) await click(page, "Continue fake worker");
  await expect(notice).toHaveText(sent);
  return { jobId, preview };
}

test("a practice quote send shows in Sent and opens the exact document", async ({ page, browser }, info) => {
  test.setTimeout(240_000);
  const { jobId, preview } = await sendPracticeQuote(page);
  const panel = page.getByRole("dialog", { name: "Your messages" });
  // Delay the real session read. The deep link must leave the loading screen visible until it can bind Sent.
  const sessionReady = Promise.withResolvers<void>();
  await page.route("**/api/session", async route => { await sessionReady.promise; await route.continue(); });
  try {
    await page.getByRole("link", { name: "See it in Sent", exact: true }).click();
    await expect(page.getByRole("main").getByText("Loading…", { exact: true })).toBeVisible();
    await expect(panel).toHaveCount(0);
  } finally { sessionReady.resolve(); }
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("tab", { name: "Sent" })).toHaveAttribute("aria-selected", "true");
  const row = panel.locator(`[data-sent-document="${preview.view.documentId}"]`);
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-focused", "true");
  await expect(row).toContainText(`Quote ${preview.view.reference}, version ${preview.view.documentVersion}`);
  await expect(row).toContainText("Practice, not really sent");
  await expect(row).toContainText("To practice-customer@example.invalid");
  await expect(row).toContainText("Shown as sent");
  await expect(row.getByRole("link", { name: "Fictional Sent list job" })).toHaveAttribute("href", `/jobs/${jobId}/overview`);
  const open = row.getByRole("link", { name: "Open the exact quote" });
  await expect(open).toHaveAttribute("data-content-hash", preview.view.contentHash);
  const artifact = await page.request.get((await open.getAttribute("href"))!);
  expect(artifact.ok()).toBe(true);
  expect(createHash("sha256").update(await artifact.body()).digest("hex")).toBe(preview.view.contentHash);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`sent-${info.project.name}.png`) });
  await info.attach(`sent-${info.project.name}`, { path: info.outputPath(`sent-${info.project.name}.png`), contentType: "image/png" });

  // Headless tabs can stay visible in the background. Drive the visibility event and keep both real reads.
  const rowsOnHide = await panel.evaluate(dialog => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    return dialog.querySelectorAll("[data-sent-document]").length;
  });
  expect(rowsOnHide).toBe(0);
  const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === "/api/practice-sent");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect((await refreshed).ok()).toBe(true);
  await expect(row).toHaveAttribute("data-focused", "true");

  // Rule 29: a second firm sees none of the first firm's rows, over HTTP and on screen.
  const separate = await browser.newContext({ baseURL: new URL(page.url()).origin, viewport: page.viewportSize()! });
  try {
    const other = await separate.newPage(); await other.goto("/practice-company");
    await expect(other.getByRole("heading", { name: "Ready for your first job", exact: true })).toBeVisible();
    const list = await readSent(other.request);
    expect(list.status()).toBe(200);
    expect(list.headers()["cache-control"]).toBe("no-store");
    expect((await list.json()).items).toEqual([]);
    expect((await other.request.get(`/api/jobs/${jobId}/quotes/artifacts/${preview.view.documentId}`)).ok()).toBe(false);
    await other.goto("/today?panel=sent");
    const empty = other.getByRole("dialog", { name: "Your messages" });
    await expect(empty.getByRole("heading", { name: "Nothing sent yet." })).toBeVisible();
    await noOverflow(other);
  } finally { await separate.close(); }
});

test("after another tab signs in as a different firm, an open page's Sent never shows that firm's rows", async ({ page }) => {
  test.setTimeout(240_000);
  const { preview } = await sendPracticeQuote(page);
  await page.getByRole("link", { name: "See it in Sent", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Your messages" });
  await expect(panel.locator(`[data-sent-document="${preview.view.documentId}"]`)).toHaveCount(1);
  await panel.getByRole("tab", { name: "Messages" }).click();
  // A second tab in the same browser signs in as another firm, replacing the shared cookie.
  const other = await page.context().newPage();
  try {
    expect((await other.request.post("/api/session")).ok()).toBe(true);
    // Its own page reads its own (empty) Sent list.
    expect((await (await readSent(other.request)).json()).items).toEqual([]);
    // Back in the first tab, which is still bound to the first firm: choosing Sent reads again and is refused.
    await panel.getByRole("tab", { name: "Sent" }).click();
    await expect(panel.getByRole("alert")).toHaveText("Your practice session changed. Reload this page to see Sent.");
    await expect(panel.locator("[data-sent-document]")).toHaveCount(0);
    // The old page's binding is refused over HTTP too.
    const stale = await page.request.get("/api/practice-sent", { headers: { "x-jobguard-page-session": "x".repeat(43) } });
    expect(stale.status()).toBe(409);
  } finally { await other.close(); }
});

test("in the shared example firm, one session never sees another session's sends", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const { jobId, preview } = await sendPracticeQuote(page, "shared example");
  const mine = await (await readSent(page.request)).json() as { items: { documentId: string }[] };
  expect(mine.items.map(item => item.documentId)).toContain(preview.view.documentId);
  const separate = await browser.newContext({ baseURL: new URL(page.url()).origin, viewport: page.viewportSize()! });
  try {
    const other = await separate.newPage();
    expect((await other.request.post("/api/session")).ok()).toBe(true);
    const theirs = await (await readSent(other.request)).json() as { items: { documentId: string }[] };
    expect(theirs.items.map(item => item.documentId)).not.toContain(preview.view.documentId);
    // Plan-check condition 1: in the same tenant, the link to the exact document is refused for another session.
    expect((await other.request.get(`/api/jobs/${jobId}/quotes/artifacts/${preview.view.documentId}`)).ok()).toBe(false);
  } finally { await separate.close(); }
  // The shared example session also holds an empty second workspace: its Sent is empty, never the primary's quote.
  const { pageSession, tenants } = await (await page.request.get("/api/session")).json() as { pageSession: string; tenants: { id: string }[] };
  expect(tenants.length).toBeGreaterThan(1);
  const second = await page.request.get(`/api/practice-sent?tenantId=${tenants[1]!.id}`, { headers: { "x-jobguard-page-session": pageSession } });
  expect(await second.json()).toEqual({ tenantId: tenants[1]!.id, items: [] });
  await page.evaluate(id => localStorage.setItem("jobguard-designed-workspace", id), tenants[1]!.id);
  await page.goto("/today?panel=sent");
  const panel = page.getByRole("dialog", { name: "Your messages" });
  await expect(panel.getByRole("heading", { name: "Nothing sent yet." })).toBeVisible();
  await expect(panel.locator(`[data-sent-document="${preview.view.documentId}"]`)).toHaveCount(0);
});

test("the Sent list refuses a request with no practice session", async ({ playwright, baseURL }) => {
  const anonymous = await playwright.request.newContext({ baseURL: baseURL! });
  try { expect((await anonymous.get("/api/practice-sent")).status()).toBe(401); } finally { await anonymous.dispose(); }
});
