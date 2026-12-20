// CW-14: the type and surface floor on the key builder screens at 360 px, on the seeded practice job.
// - No visible text under 14 px.
// - Colour contrast 4.5:1 or more (axe's color-contrast rule finds nothing).
// - No heading word breaks across two lines ("Kitche / n").
// - One header per screen, and its avatar is the firm's initials.
// - No text sits on a photo or a blur: no backdrop blur, and no photo or shaded overlay behind the page.
// Run against a started V2 stack: V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/type-floor.browser.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import AxeBuilder from "../../apps/web/node_modules/@axe-core/playwright/dist/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const SCREENS = [
  ["Today", () => "/today"],
  ["New quote", () => "/jobs/new"],
  ["Check my draft", job => `/jobs/${job}/review`],
  ["Job overview", job => `/jobs/${job}/overview`],
  ["Work", job => `/jobs/${job}/work`],
  ["Money", job => `/jobs/${job}/money`],
  ["Friday update", job => `/jobs/${job}/friday-update`],
  ["Records", job => `/jobs/${job}/records`],
  ["More", () => "/more"],
];

let browser, session, context, firm;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
  const page = await context.newPage();
  await page.goto(`${session.origin}/today`);
  firm = await page.evaluate(async () => {
    const body = await (await fetch("/api/session")).json();
    return body.tenants?.[0]?.name ?? "";
  });
  await page.close();
});
after(async () => { await context?.close(); await browser?.close(); });

/** What the page shows that breaks the floor, measured in the browser. */
function measure() {
  const small = [], splitWords = [], blurred = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode, text = node.textContent.trim();
    if (!text) continue;
    const element = node.parentElement, style = getComputedStyle(element);
    if (style.visibility === "hidden" || !element.getClientRects().length || element.closest("[aria-hidden=true]")) continue;
    if (parseFloat(style.fontSize) < 14) small.push(`${style.fontSize} "${text.slice(0, 40)}"`);
    if (element.closest("h1,h2,h3,h4")) {
      const range = document.createRange();
      for (const match of node.textContent.matchAll(/\S+/gu)) {
        range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
        const lines = new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top)));
        if (lines.size > 1) splitWords.push(match[0]);
      }
    }
  }
  for (const element of document.querySelectorAll(".jgd *")) {
    const filter = getComputedStyle(element).backdropFilter;
    if (filter && filter !== "none") blurred.push(`${element.tagName}.${String(element.className).split(" ")[0]}`);
  }
  const page = document.querySelector(".jgd");
  const backdrop = ["::before", "::after"].map(part => getComputedStyle(page, part).backgroundImage).join(" ");
  const headers = [...document.querySelectorAll("header.rr-header")].filter(header => header.getClientRects().length);
  const avatar = headers[0]?.querySelector(".rr-header-tools .rr-round:not(.rr-notify)")?.textContent.trim() ?? null;
  return { small, splitWords, blurred, photo: backdrop.includes("url(") || backdrop.includes("gradient("), headers: headers.length, avatar };
}

for (const [name, path] of SCREENS) {
  test(`CW-14 ${name} at 360 px keeps the type and surface floor`, { timeout: 120_000 }, async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${session.origin}${path(session.jobId)}`, { timeout: 90_000 });
      await page.getByRole("main").first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(3_000);
      // The header reads the session after the screen's own data; on a slow runner the initials can land later.
      await page.waitForFunction(() => document.querySelector("header.rr-header .rr-header-tools .rr-round:not(.rr-notify)")?.textContent?.trim(),
        undefined, { timeout: 30_000 }).catch(() => undefined);
      const found = await page.evaluate(measure);
      assert.deepEqual(found.small, [], `${name}: text under 14 px`);
      assert.deepEqual(found.splitWords, [], `${name}: a heading word breaks across lines`);
      assert.deepEqual(found.blurred, [], `${name}: text over a blur`);
      assert.equal(found.photo, false, `${name}: a photo or shaded overlay behind the page`);
      assert.equal(found.headers, 1, `${name}: one header`);
      const initials = firm.split(/\s+/u).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join("");
      assert.ok(initials, "the seeded firm has a name");
      assert.equal(found.avatar, initials, `${name}: the avatar is the firm's initials`);
      const contrast = (await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze()).violations
        .flatMap(violation => violation.nodes.map(node => `${node.target.join(" ")}: ${node.any[0]?.data?.contrastRatio}`));
      assert.deepEqual(contrast, [], `${name}: colour contrast under 4.5:1`);
    } finally {
      await page.close();
    }
  });
}
