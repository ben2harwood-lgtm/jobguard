import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { chromium, expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { loopbackState } from "./test/browser-session.mjs";

// Q32: K5A sign-in pattern copied until Q20 is present on this base, with the navigation wait.
// Copied from V2-BH1 browser-session.mjs at 3e9fad3b until that helper merges.
function v2Origin() {
  const origin = process.env.V2_TEST_ORIGIN;
  assert.ok(origin, "V2_TEST_ORIGIN must name the launcher's HTTPS phone origin");
  const url = new URL(origin);
  // As browser-session.mjs: plain HTTP only on loopback with V2_TEST_LOOPBACK=1 (the CI browser jobs).
  const loopback = process.env.V2_TEST_LOOPBACK === "1" && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  assert.ok(url.protocol === "https:" || loopback, "V2_TEST_ORIGIN must use HTTPS for Secure session cookies, or plain HTTP on loopback");
  return url.origin;
}

async function launchV2Browser() {
  return chromium.launch({ executablePath: process.env.V2_TEST_CHROMIUM });
}

// K5A #929 at 7560b597: one page sign-in, then enter practice with its CSRF token.
async function signInOnce(browser, { jobTitle = "Occupied-home kitchen splashback and hall decorating" } = {}) {
  const origin = v2Origin();
  let context;
  let step = "create context";
  try {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    step = "open sign-in";
    await page.goto(`${origin}/sign-in`);
    step = "request code";
    await page.getByLabel("Fictional email address").fill("builder@jobguard-v2.invalid");
    await page.getByLabel("What do you want to do?").selectOption("signin");
    await page.getByRole("button", { name: "Request code" }).click();
    const code = page.getByTestId("fixture-code");
    await expect(code).toHaveText(/^[0-9]{8}$/u);
    await page.getByLabel("Eight-digit code").fill(await code.textContent());
    step = "verify code";
    const [verified] = await Promise.all([
      page.waitForResponse(`${origin}/api/auth/verify`),
      page.getByRole("button", { name: "Verify code" }).click(),
    ]);
    assert.equal(verified.status(), 200, "Code verification must succeed");
    const { csrfToken } = await verified.json();
    assert.ok(typeof csrfToken === "string" && csrfToken, "Verification must return a CSRF token");
    step = "finish sign-in navigation";
    await page.waitForURL(url => !url.pathname.startsWith("/sign-in"));
    await page.waitForLoadState("networkidle");
    step = "enter practice";
    await page.evaluate(async token => {
      const response = await fetch("/api/auth/practice", {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token },
        body: JSON.stringify({ version: "linked-practice-company.v1", action: "enter" }),
      });
      if (!response.ok) throw new Error(`practice:${response.status}`);
    }, csrfToken);
    step = "find seeded job";
    const { DEMO_TENANT_ID } = await import("../../packages/db/dist/index.js");
    const jobs = await page.evaluate(async tenantId => {
      const response = await fetch(`/api/jobs?tenantId=${tenantId}`);
      if (!response.ok) throw new Error(`jobs:${response.status}`);
      return (await response.json()).jobs;
    }, DEMO_TENANT_ID);
    const jobId = jobs.find(job => job.title.includes(jobTitle))?.id;
    assert.ok(jobId, `The seeded job must appear in Jobs: ${jobTitle}`);
    step = "save session";
    return { origin, storageState: loopbackState(await context.storageState()), csrfToken, jobId };
  } catch (cause) {
    const error = new Error(`V2 browser session failed at ${step}`, { cause });
    error.name = "V2BrowserSessionError";
    throw error;
  } finally {
    await context?.close();
  }
}

const origin = v2Origin();
let browser, storageState, jobId;
// On a phone the job page's sticky next-step bar covers the bottom of the screen, and a tap there lands on the bar, not on
// the walk button under it (WALK-PHOTO's photo controls moved "Add room" into that band). A builder scrolls first, so
// each walk button is brought to the middle of the screen before it is tapped. Every assertion stays as it was.
const tap = async locator => { await locator.evaluate(element => element.scrollIntoView({ block: "center" })); await locator.click(); };
before(async () => {
  browser = await launchV2Browser();
  const setup = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    // F6T #928: disable Next's dev indicator before opening any pages.
    const disabled = await setup.request.post(`${origin}/__nextjs_disable_dev_indicator`);
    // 404: a built site (next start, as the pilot runs) has no dev indicator to turn off.
    assert.ok([204, 404].includes(disabled.status()), "The test stack must disable the Next.js dev indicator");
  } finally { await setup.close(); }
  ({ storageState, jobId } = await signInOnce(browser));
  // next dev compiles each route on first use, which can outlast an assertion's 5 s wait on a fresh stack (the first
  // CI run saw "Start a walk" never become ready). Open the walk read and the photo route once here so every test meets
  // them built.
  const warm = await browser.newContext({ ignoreHTTPSErrors: true, storageState });
  try {
    const read = await warm.request.get(`${origin}/api/v2-backend/jobs/${jobId}/walk`, { timeout: 600_000 });
    assert.equal(read.status(), 200, "The walk read must open before the walk tests");
    // The photo route (upload and read share one file) compiles the same way; an unknown photo is simply not found.
    const photo = await warm.request.get(`${origin}/api/jobs/${jobId}/walk-photos/00000000-0000-4000-8000-000000000000`, { timeout: 600_000 });
    assert.equal(photo.status(), 404, "The walk photo route must answer before the walk tests");
  } finally { await warm.close(); }
  if (process.env.V2_TEST_SCREENSHOTS) await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
});
after(async () => browser?.close());

// Each invocation runs all three contexts. The router must run this file three times,
// each after a fresh bootstrap + seed. An individual pass is not acceptance.
for (const [width, phone] of [[360, false], [1280, false], [390, true]]) {
  test(`B1B saved walk and exact retry at ${width}px${phone ? " phone mode" : ""}`, { timeout: 120_000 }, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true,
      storageState, isMobile: phone, hasTouch: phone });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/jobs/${jobId}/work#walk-the-job`);
      const main = page.getByRole("main");
      await main.getByRole("link", { name: "Walk the job", exact: true }).click();
      const walk = main.getByRole("region", { name: "Walk the job", exact: true });
      const start = walk.getByRole("button", { name: /^(Start a walk|Start another walk)$/u });
      await expect(start).toBeEnabled();
      await tap(start);
      await expect(walk.getByLabel("New room", { exact: true })).toBeEnabled();
      await walk.getByLabel("New room", { exact: true }).fill("Kitchen");
      await tap(walk.getByRole("button", { name: "Add room", exact: true }));
      const saved = walk.getByRole("list", { name: "Saved walk entries" });
      await expect(saved.getByTestId("walk-entry")).toHaveCount(1);
      await expect(walk.getByRole("button", { name: "Take photo", exact: true })).toBeEnabled();
      await expect(walk.getByText("Photos go under Kitchen.", { exact: true })).toBeVisible();
      assert.equal(await walk.locator("audio,video").count(), 0);

      // Let the server commit, then lose the response. Retry must replay the exact command.
      const attempts = [];
      let first = true;
      await page.route("**/api/v2-backend/jobs/*/walk", async route => {
        if (route.request().method() !== "POST") return route.continue();
        const payload = route.request().postDataJSON();
        if (payload.action !== "record" || payload.entry.kind !== "note") return route.continue();
        attempts.push(payload);
        if (first) {
          first = false;
          const committed = await route.fetch();
          assert.equal(committed.status(), 200);
          return route.fulfill({ status: 503, contentType: "application/json", body: '{"code":"WALK_UNAVAILABLE"}' });
        }
        return route.continue();
      });
      await walk.getByPlaceholder("Dictate or type what you see").fill("Keep the existing cupboard");
      await tap(walk.getByRole("button", { name: "Add note", exact: true }));
      await expect(walk.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      await expect(walk.getByRole("button", { name: "Finish walk", exact: true })).toBeDisabled();
      await expect(walk.getByText("Not saved yet", { exact: true })).toBeVisible();
      await tap(walk.getByRole("button", { name: "Retry", exact: true }));
      await expect(saved.getByTestId("walk-entry")).toHaveCount(2);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[1], attempts[0]);
      assert.equal(attempts[0].captureOrder, 2);
      await tap(walk.getByRole("button", { name: "Next room", exact: true }));
      await expect(walk.getByLabel("New room", { exact: true })).toBeFocused();
      await walk.getByLabel("New room", { exact: true }).fill("Hall");
      await tap(walk.getByRole("button", { name: "Add room", exact: true }));
      await expect(saved.getByTestId("walk-entry")).toHaveCount(3);
      await walk.getByLabel("Quantity", { exact: true }).fill("14.5");
      await walk.getByLabel("Unit", { exact: true }).fill("m²");
      await tap(walk.getByRole("button", { name: "Add measurement", exact: true }));
      await expect(saved.getByTestId("walk-entry")).toHaveCount(4);
      const before = await saved.innerText();
      const sessionId = await walk.getByRole("combobox", { name: /^Walk session/u }).inputValue();
      await page.reload();
      await expect(saved.getByTestId("walk-entry")).toHaveCount(4);
      assert.equal(await saved.innerText(), before);
      assert.deepEqual(await saved.locator("strong").allTextContents(),
        ["1. Kitchen", "2. Keep the existing cupboard", "3. Hall", "4. 14.5 m²"]);
      await expect(saved.getByText("Saved", { exact: true })).toHaveCount(4);
      await expect(saved.getByText(/phone time/u)).toHaveCount(4);
      const read = await page.request.get(`${origin}/api/v2-backend/jobs/${jobId}/walk?sessionId=${sessionId}`);
      assert.equal(read.status(), 200);
      const { sessions } = await read.json();
      assert.equal(sessions[0].entries.length, 4);
      assert.equal(sessions[0].entries.filter(entry => entry.commandId === attempts[0].commandId).length, 1);
      assert.deepEqual(sessions[0].entries.map(entry => [entry.captureOrder, entry.linkedRoom]),
        [[1, "Kitchen"], [2, "Kitchen"], [3, "Hall"], [4, "Hall"]]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (process.env.V2_TEST_SCREENSHOTS) await page.screenshot({
        path: `${process.env.V2_TEST_SCREENSHOTS}/v2-b1b-walk-${width}${phone ? "-phone" : ""}.png`, fullPage: true });
      await walk.getByRole("combobox", { name: /^Pick a room/u }).selectOption("Kitchen");
      await expect(saved.getByTestId("walk-entry")).toHaveCount(5);
      await expect(walk.getByRole("heading", { name: "So far in Kitchen", exact: true })).toBeVisible();
      await expect(walk.getByText("Keep the existing cupboard", { exact: true })).toHaveCount(1);
      await tap(walk.getByRole("button", { name: "Finish walk", exact: true }));
      await page.waitForURL(`${origin}/jobs/${jobId}/work`);
    } finally { await context.close(); }
  });
}

// WALK-PHOTO (replaces #973): a photo taken before any room waits in Needs room, is filed under a room, and a photo
// taken in a room goes straight under it. Both show their saved thumbnail, read back from the server.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
test("WALK-PHOTO photo before a room waits in Needs room, then is filed and shown at 360px", { timeout: 120_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 360, height: 900 }, ignoreHTTPSErrors: true, storageState });
  try {
    const page = await context.newPage();
    // CW-09 folds the Work tab by stage; the hash opens the walk, as in the B1B cases above.
    await page.goto(`${origin}/jobs/${jobId}/work#walk-the-job`);
    const main = page.getByRole("main");
    await main.getByRole("link", { name: "Walk the job", exact: true }).click();
    const walk = main.getByRole("region", { name: "Walk the job", exact: true });
    const start = walk.getByRole("button", { name: /^(Start a walk|Start another walk)$/u });
    await expect(start).toBeEnabled();
    await tap(start);
    await expect(walk.getByText("Photos taken before you add a room wait in Needs room.", { exact: true })).toBeVisible();
    const take = walk.getByRole("button", { name: "Take photo", exact: true });
    assert.ok((await take.boundingBox()).height >= 48);
    // The photo input is reached only through Take photo, which waits for the new walk to finish saving.
    await expect(take).toBeEnabled();
    const input = walk.getByTestId("walk-photo-input");
    await input.setInputFiles({ name: "before.png", mimeType: "image/png", buffer: png });
    const waiting = walk.getByRole("article", { name: "Photo 1 needs room", exact: true });
    await expect(waiting.getByRole("img", { name: "Photo 1", exact: true })).toBeVisible();
    await walk.getByLabel("New room", { exact: true }).fill("Kitchen");
    await tap(walk.getByRole("button", { name: "Add room", exact: true }));
    await waiting.getByRole("combobox", { name: /^File under…/u }).selectOption({ label: "Kitchen (room 2)" });
    await tap(waiting.getByRole("button", { name: "File photo 1", exact: true }));
    await expect(walk.getByText("Nothing waiting for a room.", { exact: true })).toBeVisible();
    await expect(walk.getByRole("img", { name: "Photo 1 in Kitchen", exact: true }).first()).toBeVisible();
    await input.setInputFiles({ name: "kitchen.png", mimeType: "image/png", buffer: png });
    const second = walk.getByRole("img", { name: "Photo 3 in Kitchen", exact: true }).first();
    await expect(second).toBeVisible();
    const bytes = await page.request.get(new URL(await second.getAttribute("src"), origin).href);
    assert.equal(bytes.status(), 200);
    assert.equal(bytes.headers()["content-type"], "image/png");
    assert.deepEqual(Buffer.from(await bytes.body()), png);
    // A large photo is shrunk on the phone before it is sent: longest side 2048 px, as a JPEG.
    const big = Buffer.from((await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 3000; canvas.height = 1500;
      const draw = canvas.getContext("2d");
      draw.fillStyle = "#3a6"; draw.fillRect(0, 0, 3000, 1500);
      return canvas.toDataURL("image/png");
    })).split(",")[1], "base64");
    await input.setInputFiles({ name: "wide.png", mimeType: "image/png", buffer: big });
    const shrunk = walk.getByRole("img", { name: "Photo 4 in Kitchen", exact: true }).first();
    await expect(shrunk).toBeVisible();
    const sent = await page.request.get(new URL(await shrunk.getAttribute("src"), origin).href);
    assert.equal(sent.headers()["content-type"], "image/jpeg");
    assert.deepEqual(await shrunk.evaluate(async img => { await img.decode(); return [img.naturalWidth, img.naturalHeight]; }), [2048, 1024]);
    await page.reload();
    const saved = walk.getByRole("list", { name: "Saved walk entries" });
    await expect(saved.getByTestId("walk-entry")).toHaveCount(4);
    await expect(saved.getByRole("img", { name: "Photo 1 in Kitchen", exact: true })).toBeVisible();
    await expect(walk.getByText("Nothing waiting for a room.", { exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  } finally { await context.close(); }
});
