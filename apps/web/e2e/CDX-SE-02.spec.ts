import { expect, test } from "@playwright/test";

test("Jobs conceals the pending detail and clears an open profile on a real session change", async ({ page, baseURL }, testInfo) => {
  const origin = process.env.V2_TEST_ORIGIN ?? baseURL!;
  await page.goto(new URL("/jobs", origin).href);
  const startExample = () => page.evaluate(async () => (await fetch("/api/session", { method: "POST" })).ok);
  expect(await startExample()).toBe(true);
  const jobId = await page.evaluate(async () => {
    const { tenants } = await (await fetch("/api/session")).json();
    const result = await fetch("/api/jobs/capture", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ contractVersion: "job_capture_v1", requested_tenant_id: tenants[0].id,
        captureId: crypto.randomUUID(), fixtureId: "sbox-session-isolation",
        source: { kind: "text", text: "JOB: Fictional isolation job\nITEM: Paint fictional room | £100.00" } }),
    });
    if (result.status !== 201) throw new Error(`Capture failed (${result.status})`);
    return (await result.json()).jobId as string;
  });
  await page.goto(new URL(`/jobs/${jobId}/overview`, origin).href);
  const main = page.getByRole("main");
  const caption = main.getByTestId("designed-job-overview");
  await expect(caption).toHaveAttribute("data-job-id", jobId);
  const title = await main.locator("header h1").innerText();

  // Hold the real bound response without substituting a successful reply.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/jobs?*", async route => { await held; await route.continue(); }, { times: 1 });
  const pending = page.waitForRequest("**/api/jobs?*");
  const focus = () => page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await focus();
  await pending;
  try {
    await expect(caption).toBeHidden();
    await expect(main.locator("header h1")).not.toHaveText(title);
    await testInfo.attach("pending-job-read", { body: await page.screenshot(), contentType: "image/png" });
  } finally { release(); }
  await expect(caption).toBeVisible();
  await main.getByRole("button", { name: "Alex profile" }).click();
  await expect(page.getByRole("dialog")).toContainText("Alex Builder");
  expect(await startExample()).toBe(true);
  await focus();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(main.getByRole("alert")).toContainText("Another tab signed in");
  await expect(caption).toHaveCount(0);
  await expect(page.locator(".rr-rail .rr-navigation b")).toHaveText("0");
  await expect(main.getByRole("button", { name: "Alex profile" })).toHaveCount(0);
  await expect(page.locator("html")).toHaveJSProperty("scrollWidth", await page.locator("html").evaluate(el => el.clientWidth));
  await testInfo.attach("session-changed", { body: await page.screenshot(), contentType: "image/png" });
  testInfo.annotations.push({ type: "tap-count", description: "1 tap to open the profile; 0 taps to hide job details during re-read and clear the changed session. Session setup and focus events are test controls." });
  await page.reload();
  await expect(main.getByRole("alert")).toContainText("Use a job available to this practice session");
});
