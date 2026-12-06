// PREVIEW ONLY. Plays a recorded walk (WAV) into the live preview through Chromium's fake microphone, as a builder would:
// Talk through a quote -> Finish -> Use these words -> draft -> review -> price -> save -> reload -> reopen.
//   node tools/tommy-preview/voice-walk.cjs <preview origin> <wav> <out dir>
// Prints one JSON line with the words heard, the drafted rows, totals before/after reopen, and the problems found.
const { createRequire } = require("node:module");
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = process.env.WALK_PLAYWRIGHT ? require(process.env.WALK_PLAYWRIGHT) : createRequire(path.join(__dirname, "../../apps/web/package.json"))("@playwright/test");
const [base, wav, out] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const result = { base, wav: path.basename(wav), problems: [] };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${path.resolve(wav)}`] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["microphone"] });
  const page = await ctx.newPage();
  const api = [];
  page.on("response", r => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/speech") || u.pathname === "/api/jobs/capture") api.push(`${r.status()} ${r.request().method()} ${u.pathname}`); });
  const shot = n => page.screenshot({ path: path.join(out, `${n}.png`), fullPage: true });
  const click = name => page.getByRole("button", { name, exact: true }).first().click();
  try {
    for (let attempt = 0; ; attempt++) {
      await page.goto(`${base}/sign-in`);
      await page.getByLabel("Fictional email address").fill("builder@jobguard-v2.invalid");
      await page.getByLabel("What do you want to do?").selectOption("signin");
      await click("Request code");
      const code = page.getByTestId("fixture-code");
      try { await code.waitFor({ timeout: 15000 }); } catch { if (attempt < 2) { await sleep(65000); continue; } throw new Error("no sign-in code"); }
      await page.getByLabel("Eight-digit code").fill((await code.textContent()).trim());
      await click("Verify code"); await sleep(3000); break;
    }
    await page.goto(`${base}/jobs/new`);
    await page.getByRole("heading", { name: "Walk the job" }).waitFor({ timeout: 60000 });
    const status = await page.evaluate(() => fetch("/api/speech/transcribe", { cache: "no-store" }).then(r => r.json()));
    result.hostedSpeech = status;
    await sleep(1500);
    await click("Talk through a quote");
    await sleep(Number(process.env.WALK_SECONDS || 15) * 1000);
    await shot("1-listening");
    await page.getByRole("button", { name: /Finish and show my words|Stop listening/u }).first().click();
    await page.getByRole("button", { name: "Use these words", exact: true }).waitFor({ timeout: 90000 });
    result.words = await page.getByLabel("Words to review").inputValue();
    await click("Use these words");
    const captured = page.waitForResponse(r => r.url().endsWith("/api/jobs/capture") && r.request().method() === "POST");
    await page.locator(".designed-capture").getByRole("button", { name: "Make my draft", exact: true }).click();
    const capture = await (await captured).json();
    result.jobId = capture.jobId; result.source = capture.source?.kind;
    await page.goto(`${base}/jobs/${capture.jobId}/work`);
    await page.getByRole("heading", { name: "Check the work items", exact: true }).waitFor({ timeout: 60000 });
    await sleep(1500);
    result.rooms = await page.locator(".room-head h2").allTextContents();
    const lines = page.locator(".review-line");
    result.rows = [];
    for (let i = 0; i < await lines.count(); i++) {
      const line = lines.nth(i);
      const v = name => line.getByRole("textbox", { name }).inputValue();
      result.rows.push({ description: await v(/^Description /u), quantity: await v(/^Quantity /u), unit: await v(/^Unit /u), price: await v(/^Price /u) });
    }
    result.totalDrafted = (await page.getByTestId("running-total").first().textContent())?.trim();
    result.questions = await page.getByRole("textbox", { name: /^Answer /u }).evaluateAll(els => els.map(e => e.getAttribute("aria-label")));
    await shot("2-review");
    await page.getByLabel("Customer name", { exact: true }).fill("Practice Customer");
    await page.getByLabel("Premises address", { exact: true }).fill("1 Practice Street");
    const postcode = page.getByLabel("UK postcode", { exact: true });
    if (!(await postcode.inputValue())) await postcode.fill("SW1A 1AA");
    await click("Save customer and site"); await sleep(1500);
    result.filled = [];
    for (let i = 0; i < await lines.count(); i++) {
      const line = lines.nth(i);
      const q = line.getByRole("textbox", { name: /^Quantity /u });
      if (!(await q.inputValue()) && /handle/iu.test(result.rows[i]?.description ?? "")) { await q.fill("4"); result.filled.push(`row ${i + 1} quantity 4`); }
      await line.getByRole("button", { name: /^Accept /u }).click(); await sleep(400);
    }
    const answers = page.getByRole("textbox", { name: /^Answer /u });
    for (let i = 0; i < await answers.count(); i++) await answers.nth(i).fill("Builder removes the waste in this practice job.");
    result.totalAccepted = (await page.getByTestId("running-total").first().textContent())?.trim();
    await click("Save review"); await sleep(1500);
    await click("Confirm scope"); await sleep(2500);
    await click("Price the work");
    const quote = page.locator(".quote-editor");
    await quote.and(page.locator('[data-quote-ready="true"]')).waitFor({ timeout: 60000 });
    result.netBeforeSave = (await page.getByTestId("quote-net").textContent())?.trim();
    await click("Save draft revision");
    await page.getByTestId("quote-revision").filter({ hasText: "1" }).waitFor({ timeout: 30000 });
    await page.reload();
    await page.goto(`${base}/jobs`);
    await page.goto(`${base}/jobs/${capture.jobId}/work`);
    await click("Price the work");
    await quote.and(page.locator('[data-quote-ready="true"]')).waitFor({ timeout: 60000 });
    result.reopened = {
      revision: (await page.getByTestId("quote-revision").textContent())?.trim(),
      net: (await page.getByTestId("quote-net").textContent())?.trim(),
      lines: await quote.getByRole("textbox", { name: /^Unit rate /u }).count(),
    };
    await shot("3-reopened");
  } catch (e) { result.problems.push(String(e.message).split("\n")[0]); await shot("fail").catch(() => {}); }
  if (result.rows && result.rows.length !== 3) result.problems.push(`drafted ${result.rows.length} rows, expected 3`);
  if (result.reopened && result.reopened.net !== "GBP 380.00") result.problems.push(`reopened net ${result.reopened.net}, expected GBP 380.00`);
  if (result.reopened && result.reopened.lines !== 3) result.problems.push(`reopened quote has ${result.reopened.lines} lines, expected 3`);
  result.api = api; result.pass = result.problems.length === 0 && !!result.reopened;
  console.log(JSON.stringify(result));
  await browser.close();
})();
