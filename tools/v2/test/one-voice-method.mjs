// CW-19 screen/capture proof. Registered by quote-to-paid.browser.test.mjs to reuse its sign-in.
// Speech hardware alone is faked; all application reads and writes use the real V2 stack.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { expect as baseExpect } from "../../../apps/web/node_modules/@playwright/test/index.mjs";
import { v2Context, v2Origin } from "./browser-session.mjs";
const expect = baseExpect.configure({ timeout: 120_000 });

export function registerVoiceMethodProof(getSession) {
  for (const width of [360, 1280]) test(`CW-19: one voice control for quotes and extras at ${width}px`, async () => {
    const { browser, session } = getSession();
    const context = await v2Context(browser, session.storageState, width);
    const quoteWords = `JOB: CW19 capture ${width}\nITEM: Paint walls | £240.00`;
    const extraWords = `CW19 fit a new rail ${width}`;
    // The injected adapter is the existing on-device test contract, never a provider request.
    await context.addInitScript(() => {
      window.__JOBGUARD_SPEECH_ADAPTER__ = {
        configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
        available: async () => "installed", install: async () => true,
        start: callbacks => ({
          stop: () => { callbacks.final(window.__CW19_WORDS__, "cw19-phrase"); callbacks.end(); },
          cancel: () => {},
        }),
      };
    });
    const page = await context.newPage();
    const outside = [];
    context.on("request", request => { if (new URL(request.url()).origin !== v2Origin()) outside.push(request.url()); });
    async function screenshot(name) {
      if (!process.env.V2_TEST_SCREENSHOTS) return;
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `cw19-${width}-${name}.png`), fullPage: true });
    }
    async function checkLayout() {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "no horizontal page overflow");
    }
    async function capture(scope, words, flow, label = "Say the work") {
      await page.evaluate(value => { window.__CW19_WORDS__ = value; }, words);
      const say = scope.getByRole("button", { name: label, exact: true });
      await expect(say).toBeEnabled();
      assert.ok((await say.boundingBox()).height >= 48);
      await say.click(); // tap 1
      const finish = scope.getByRole("button", { name: "Finish and show my words", exact: true });
      await expect(finish).toBeVisible();
      assert.ok((await finish.boundingBox()).height >= 48);
      assert.equal(await scope.locator("button").last().innerText(), "Finish and show my words");
      await finish.click(); // tap 2
      await expect(scope.getByLabel("Words to review")).toHaveValue(words);
      const use = scope.getByRole("button", { name: "Use these words", exact: true });
      assert.ok((await use.boundingBox()).height >= 48);
      assert.equal(await scope.locator("button").last().innerText(), "Use these words");
      await checkLayout(); await screenshot(`${flow}-words-to-review`);
      await use.click(); // tap 3: reviewed words move to the existing form, nothing saved yet
    }
    try {
      await page.goto(`${v2Origin()}/jobs/new`);
      const main = page.getByRole("main");
      const quoteVoice = main.locator(".dictation");
      await expect(quoteVoice).toBeVisible();
      await quoteVoice.getByRole("button", { name: "Type it instead", exact: true }).click();
      await expect(main.getByLabel("Work details")).toBeFocused();
      await capture(quoteVoice, quoteWords, "quote");
      await expect(main.getByLabel("Work details")).toHaveValue(quoteWords);
      await checkLayout(); await screenshot("quote-readback");
      const captured = page.waitForResponse(response => response.url().endsWith("/api/jobs/capture") && response.request().method() === "POST");
      await main.getByRole("button", { name: "Make my draft", exact: true }).click(); // tap 4 saves
      const response = await captured;
      assert.equal(response.status(), 201);
      const saved = await response.json();
      assert.equal(saved.source.text, quoteWords);
      assert.equal(saved.source.kind, "browser_local_transcript");
      // The persisted source remains the same after leaving and reopening the saved draft.
      await page.goto(`${v2Origin()}/jobs/${saved.jobId}/work`);
      await page.reload();
      const proposal = await page.evaluate(async id => {
        const response = await fetch(`/api/jobs/${id}/proposal`);
        if (!response.ok) throw new Error(`proposal:${response.status}`);
        return response.json();
      }, saved.jobId);
      assert.equal(proposal.source.text, quoteWords);
      assert.equal(proposal.source.kind, saved.source.kind);

      // Outside review (Neon, fbed64fe): the seeded job stops at acceptance, and extras open only on a live job. Plan it
      // and switch it live first, as the journey does. The second width finds it live already.
      await page.goto(`${v2Origin()}/jobs/${session.jobId}/work#work-plan`);
      const plan = page.locator("#work-plan");
      const makePlan = plan.getByRole("button", { name: "Make the plan", exact: true });
      const accepted = plan.getByText("Accepted plan", { exact: true }), live = plan.getByText("Live plan", { exact: true });
      await expect(makePlan.or(accepted).or(live)).toBeVisible();
      if (await makePlan.isVisible()) { await makePlan.click(); await expect(accepted).toBeVisible(); }
      if (!await live.isVisible()) {
        await plan.getByRole("button", { name: "Switch live", exact: true }).click();
        await expect(live).toBeVisible();
      }
      await page.goto(`${v2Origin()}/jobs/${session.jobId}/work#variations-title`);
      const extras = page.getByRole("main").getByRole("region", { name: "Extra work and omissions", exact: true });
      const extraVoice = extras.locator(".dictation");
      await expect(extraVoice).toBeVisible();
      await extraVoice.getByRole("button", { name: "Type it instead", exact: true }).click();
      await expect(extras.getByLabel("Description", { exact: true })).toBeFocused();
      await capture(extraVoice, extraWords, "extra", "Say the extra");
      await expect(extras.getByLabel("Description", { exact: true })).toHaveValue(extraWords);
      await checkLayout(); await screenshot("extra-readback");
      const proposed = page.waitForResponse(response => response.url().endsWith(`/api/jobs/${session.jobId}/variations`) && response.request().method() === "POST");
      await extras.getByRole("button", { name: "Add extra", exact: true }).click(); // tap 4 saves
      assert.ok((await proposed).ok());
      await expect(extras.locator(".variation-said").filter({ hasText: extraWords })).toBeVisible();
      await page.reload();
      await expect(extras.locator(".variation-said").filter({ hasText: extraWords })).toBeVisible();
      // Each saved extra starts a fresh take, with no preceding words waiting to be reused.
      await expect(extras.getByLabel("Words to review")).toHaveCount(0);
      await checkLayout();
      assert.deepEqual(outside, [], "no off-origin requests or speech uploads");
    } finally { await context.close(); }
  });
}
