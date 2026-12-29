// Local Next server only, JOBGUARD_LOCAL_V2=1 JOBGUARD_ENV=pilot_no_charge.
// Intercept both customer endpoints. The Q99 seed test proves real persistence and replay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AxeBuilder } from "../../apps/web/node_modules/@axe-core/playwright/dist/index.mjs";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, v2Origin } from "./test/browser-session.mjs";

test("customer checks the total, goes back and confirms once at 360px", async t => {
  const origin = v2Origin();
  assert.ok(["127.0.0.1", "localhost"].includes(new URL(origin).hostname));
  const browser = await launchV2Browser();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true });
  const page = await context.newPage();
  const main = page.getByRole("main");
  const button = name => main.getByRole("button", { name, exact: true });
  const quote = { id: "q1", revision: 1, hash: "a".repeat(64), document: {
    reference: "Q1", issuer: { name: "Bramble Builders", email: "office@bramble.example.com" },
    customer: { name: "Sam", address: ["1 Test Street"] }, exclusions: [], qualifications: [],
    lines: [{ scopeItemId: "a", description: "Tile floor", quantity: "1", unit: "job", netPence: 10000 }],
    subtotalPence: 10000, discountPence: 0, netPence: 10000, taxPence: 2000, totalPence: 12000,
  } };
  let posts = 0;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/customer-portal/quote") return route.fulfill({ json: {
      jobId: "job1", jobRevision: 1, quote, status: posts ? "accepted" : "quoting",
      pilot: { jobTitle: "New floor", acceptedAt: posts ? "2026-12-19T10:00:00Z" : null },
    } });
    if (url.pathname === "/api/customer-portal/quote-accept") {
      posts++;
      return route.fulfill({ json: {} });
    }
    return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
  });
  async function checkPage() {
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    assert.deepEqual(violations.map(v => [v.id, v.nodes.map(n => n.failureSummary)]), []);
    for (const target of await main.locator("button, a").all()) {
      const box = await target.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 360);
    }
  }
  await page.goto(origin + "/customer/quote?job=job1");
  await expect(main.locator("dt")).toHaveText(["Job subtotal before VAT", "VAT", "Total including VAT"]);
  await expect(main.locator("dd")).toHaveText(["£100.00", "£20.00", "£120.00"]);
  await checkPage();
  const accept = button("Accept this quote");
  await accept.tap();
  await expect(main.getByRole("heading", { name: "Accept this quote from Bramble Builders for £120.00?" })).toBeVisible();
  await checkPage();
  await button("Go back").tap();
  await expect(accept).toBeVisible();
  assert.equal(posts, 0);
  await accept.tap();
  const confirm = button("Confirm and accept");
  await confirm.scrollIntoViewIfNeeded();
  const box = await confirm.boundingBox();
  assert.ok(box && box.height >= 48);
  for (let i = 0; i < 2; i++) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  const receipt = main.getByText("You accepted this quote on 19 December 2026.");
  await expect(receipt).toBeVisible();
  await page.reload();
  await expect(receipt).toBeVisible();
  await expect(main.getByRole("button")).toHaveCount(0);
  assert.equal(posts, 1);
  await checkPage();
});
