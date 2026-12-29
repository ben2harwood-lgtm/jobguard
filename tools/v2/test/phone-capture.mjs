import assert from "node:assert/strict";
import { expect as baseExpect } from "../../../apps/web/node_modules/@playwright/test/index.mjs";
import { generatePracticePng } from "../../../packages/db/dist/index.js";

const expect = baseExpect.configure({ timeout: 90_000 });
const waiting = "Saved on this phone. It will send when you have signal.";

// CW-29 / CW-45a. Reuse the journey's signed-in builder and live job. No intercepted successes.
export async function phoneCapture(page, origin, jobId, shot) {
  const browser = page.context();
  // Offline must reach the service worker as well as the page, as it does on a phone (see quote-to-paid.browser.test.mjs).
  assert.ok(process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS,
    "set PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1 before launching the browser, or setOffline won't reach the service worker");
  const main = page.locator("main#main");
  const work = origin + "/jobs/" + jobId + "/work#variations-title";
  await page.addInitScript(() => {
    window.__JOBGUARD_SPEECH_ADAPTER__ = {
      configuration: { language: "en-GB", processLocally: true, remoteFallback: false },
      available: async () => "installed",
      start(callbacks) {
        queueMicrotask(() => { callbacks.final("Fictional door hung", "one"); callbacks.end(); });
        return { stop() {}, cancel() {} };
      },
    };
  });
  await page.goto(work);
  const diary = main.getByTestId("job-diary");
  const note = diary.getByLabel("Note", { exact: true });
  const description = main.locator(".variation-entry").getByLabel("Description", { exact: true });
  // The work page's first open sends about 35 reads (twice under next dev) while the demo-only purchase-order panel
  // polls materials and orders every 1.5 s, and the diary's own read queues behind them in the browser's six
  // connections: on CI at 360px it took over 90 s (#1628 at 6da8f87c; locally about 130 s). The diary unlocks once its
  // own read and the phone draft have loaded, so wait for that, not for the page.
  const settled = { timeout: 300_000 };
  await expect(note).toBeEditable(settled);
  await expect(description).toBeEditable(settled);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);

  const words = "Fictional west wall painted";
  const extra = "Add a second handrail";
  await note.fill(words);
  await expect(diary.getByText("Draft saved on this phone.")).toBeVisible();
  await page.reload();
  await expect(note).toHaveValue(words);
  await description.fill("Add a second");
  await expect(main.locator(".variation-workspace").getByText("Draft saved on this phone.")).toBeVisible();

  const requests = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/(variations|site-photo|diary)$/u.test(request.url())) requests.push(request);
  });
  let taps = 0;
  async function tap(name) {
    const button = main.getByRole("button", { name, exact: true });
    await expect(button).toBeEnabled();
    assert.ok((await button.boundingBox()).height >= 48);
    await button.click();
    taps++;
  }
  await browser.setOffline(true);
  try {
    // The page has seen the signal drop; the price box stays usable so a typed price can be cleared.
    await expect(main.getByText("You can save a draft now. Leave the price blank: prices need signal.")).toBeVisible();
    await expect(main.getByLabel("Variation price (£, optional)")).toBeEnabled();
    await expect(main.getByLabel("Variation price (£, optional)")).toHaveValue("");
    await description.fill(extra);
    await tap("Save note");
    await expect(note).toHaveValue("");
    await diary.getByRole("button", { name: "Say a note" }).click();
    await diary.getByRole("button", { name: "Use these words" }).click();
    await expect(note).toHaveValue("Fictional door hung");
    await tap("Save note");
    await expect(note).toHaveValue("");
    await tap("Add extra");
    await expect(description).toHaveValue("");
    const chooser = page.waitForEvent("filechooser");
    await tap("Add a photo");
    await (await chooser).setFiles({ name: "practice.png", mimeType: "image/png", buffer: Buffer.from(generatePracticePng("completion-photo")) });
    await expect(main.getByText("Photo saved on this phone.")).toBeVisible();
    await expect(main.getByTestId("phone-status")).toHaveText(waiting);
    assert.equal(requests.length, 0);
    assert.equal(taps, 4, "four saves, plus two speech taps and the phone file picker");
    await shot(page, "cw29-queued-360.png");
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("main")).toContainText("No signal.");
    await expect(page.getByRole("main")).not.toContainText(/will send/i);
    await expect(page.getByRole("main")).not.toContainText(words);
  } finally { await browser.setOffline(false); }

  // Signal back: the holding page reloads the whole work page, which sends its ~50 reads again at once. Under next dev
  // over HTTP/1.1 the browser runs six at a time, so the diary only appears once the job read queued behind them
  // answers, and a phone send can wait in the same queue past its 30 s limit and go again on the next 30 s try
  // (#1628 Q104B on train 20261229-1058; reproduced locally with every read held 7 s: all four sends saved in under
  // 4 s, the job read still queued 45 s later). Allow the same settle time as the first open.
  await expect(main.getByTestId("phone-status")).toHaveText("Saved to the job.", settled);
  await expect(diary.getByTestId("diary-entry").filter({ hasText: words })).toHaveCount(1, settled);
  await expect(diary.getByTestId("diary-entry").filter({ hasText: "Fictional door hung" })).toContainText("Dictated");
  const row = main.getByRole("article").filter({ has: page.getByRole("heading", { name: extra, exact: true }) });
  await expect(row).toContainText("Needs a price");
  const proposal = requests.find(request => request.url().endsWith("/variations")).postDataJSON();
  assert.equal(proposal.price, null);
  assert.equal(proposal.action, "propose");
  assert.ok(requests.some(request => request.url().endsWith("/site-photo")));
  await page.reload();
  // The same ~50 reads again after this reload.
  await expect(diary.getByTestId("diary-entry").filter({ hasText: words })).toHaveCount(1, settled);
  await expect(row).toHaveCount(1);
  await expect(description).toHaveValue("");
  await expect(note).toHaveValue("");

  await page.goto(origin + "/more", { timeout: 120_000 });
  const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel="manifest"]').href)).json());
  assert.equal(manifest.name, "Complete Works");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/today");
  for (const icon of manifest.icons) {
    assert.equal(new URL(icon.src, origin).origin, origin);
    assert.equal(await page.evaluate(async src => {
      const image = new Image(); image.src = src; await image.decode(); return image.width + "x" + image.height;
    }, icon.src), icon.sizes);
  }
  await expect(main.getByRole("button", { name: "Add to home screen" })).toBeVisible();
  // Exercise the browser event handshake without installing anything on the test host.
  await page.evaluate(() => window.dispatchEvent(Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
    prompt: async () => { document.body.dataset.prompted = "yes"; },
  })));
  await tap("Add to home screen");
  await expect(page.locator("body")).toHaveAttribute("data-prompted", "yes");
  assert.equal(taps, 5, "one more tap opens the install prompt");
  await shot(page, "cw45a-more-360.png");
}
