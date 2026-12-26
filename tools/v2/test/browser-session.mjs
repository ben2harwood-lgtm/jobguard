import assert from "node:assert/strict";
import { chromium, expect } from "../../../apps/web/node_modules/@playwright/test/index.mjs";

export function v2Origin() {
  const origin = process.env.V2_TEST_ORIGIN;
  assert.ok(origin, "V2_TEST_ORIGIN must name the launcher's HTTPS phone origin");
  const url = new URL(origin);
  // Only with V2_TEST_LOOPBACK=1 (the CI v2-seed job): Chromium treats plain-HTTP loopback as a secure context, so
  // Secure session cookies still hold there. Every other run needs the HTTPS phone origin.
  const loopback = process.env.V2_TEST_LOOPBACK === "1" && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  assert.ok(url.protocol === "https:" || loopback, "V2_TEST_ORIGIN must use HTTPS for Secure session cookies, or plain HTTP on loopback");
  return url.origin;
}

// Browser tests job (22 Dec): on plain-HTTP loopback the identity cookie is still set Secure. A page sends it (Chromium
// treats loopback as secure), but Playwright's context.request does not, so a test's own API reads came back 401. On
// loopback only, the saved sign-in drops the Secure flag so pages and context.request send the same cookies.
export function loopbackState(state) {
  const url = new URL(process.env.V2_TEST_ORIGIN ?? "https://invalid");
  const loopback = process.env.V2_TEST_LOOPBACK === "1" && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  if (!loopback) return state;
  return { ...state, cookies: state.cookies.map(cookie => cookie.domain === url.hostname ? { ...cookie, secure: false } : cookie) };
}

// The same, for a context that signed in on its own page: re-add its cookies without the Secure flag (loopback only).
export async function loopbackContext(context) {
  const state = await context.storageState();
  const fixed = loopbackState(state);
  if (fixed !== state) await context.addCookies(fixed.cookies);
}

export async function launchV2Browser() {
  return chromium.launch({ executablePath: process.env.V2_TEST_CHROMIUM });
}

// K5A #929 at 7560b597: one page sign-in, then enter practice with its CSRF token.
// `localPart` picks the fictional builder: "second-builder" is a second firm (as in seed.integration.test.mjs).
export async function signInOnce(browser, { jobTitle = "Occupied-home kitchen splashback and hall decorating", localPart = "builder" } = {}) {
  const origin = v2Origin();
  let context;
  let step = "create context";
  try {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    step = "open sign-in";
    await page.goto(`${origin}/sign-in`);
    step = "request code";
    await page.getByLabel("Fictional email address").fill(`${localPart}@jobguard-v2.invalid`);
    await page.getByLabel("What do you want to do?").selectOption("signin");
    // QD-08: several journeys sign in as the same builder one after another, and a sign-in code is rate limited
    // (1 per email per minute, 10 per 10 minutes). On a 429, wait it out and ask again, as the H2 restore test does.
    for (let attempt = 0; ; attempt++) {
      const [requested] = await Promise.all([
        page.waitForResponse(`${origin}/api/auth/request`),
        page.getByRole("button", { name: "Request code" }).click(),
      ]);
      if (requested.status() !== 429 || attempt === 11) break;
      await page.waitForTimeout(61_000);
    }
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
    await page.waitForLoadState("load");
    step = "enter practice";
    await page.evaluate(async token => {
      const response = await fetch("/api/auth/practice", {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token },
        body: JSON.stringify({ version: "linked-practice-company.v1", action: "enter" }),
      });
      if (!response.ok) throw new Error(`practice:${response.status}`);
    }, csrfToken);
    step = "find seeded job";
    // Use the signed-in workspace's own tenant, as WALK-3.spec.ts does, so the
    // helper never reads fixture constants from the database package.
    const jobs = await page.evaluate(async () => {
      const session = await fetch("/api/session");
      if (!session.ok) throw new Error(`session:${session.status}`);
      const tenantId = (await session.json()).tenants?.[0]?.id;
      if (!tenantId) throw new Error("session:no-tenant");
      const response = await fetch(`/api/jobs?tenantId=${encodeURIComponent(tenantId)}`);
      if (!response.ok) throw new Error(`jobs:${response.status}`);
      return (await response.json()).jobs;
    });
    // jobTitle null: a firm without the seeded job (such as second-builder), so no job is looked for.
    const jobId = jobTitle === null ? null : jobs.find(job => job.title.includes(jobTitle))?.id;
    if (jobTitle !== null) assert.ok(jobId, `The seeded job must appear in Jobs: ${jobTitle}`);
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

export async function v2Context(browser, storageState, width) {
  return browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true, storageState });
}

// QD-08: an API call made from the page, so it carries the session cookie on the CI loopback origin too. Playwright's
// context.request is not a secure context, so it drops the Secure session cookie over plain HTTP.
export async function pageApi(page, path, { method = "GET", data } = {}) {
  return page.evaluate(async ({ path, method, data }) => {
    const response = await fetch(path, { method, headers: data === undefined ? {} : { "content-type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body };
  }, { path, method, data });
}
