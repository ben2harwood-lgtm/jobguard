import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_TENANT_ID as tenantId } from "@jobguard/db";
import { expect, test, type Page } from "@playwright/test";

test.skip(!process.env.V2_TEST_ORIGIN, "Requires the embedded V2 launcher.");

const widths = [360, 1280] as const;
const shots = fileURLToPath(new URL("./artifacts/v2-site-progress", import.meta.url));
const extra = "Fictional extra: refit the hall door stop";
const attestation = "Builder-recorded practice acceptance — not an authenticated customer signature";

type Reply = { status: number; body: unknown };
type Item = { scopeItemId: string; description: string; stage: string; revision: number; proofItem: boolean };
type View = { jobId: string; live: boolean; items: Item[]; allComplete: boolean };

// Call the app from the page itself, so the browser's own cookie and origin rules apply.
async function call(page: Page, path: string, data?: unknown): Promise<Reply> {
  return page.evaluate(async ([target, payload]) => {
    const response = await fetch(target, payload === undefined ? { cache: "no-store" } : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json() };
  }, [path, data] as const);
}

async function json<T>(reply: Promise<Reply>): Promise<T> {
  const { status, body } = await reply;
  expect(status < 300, JSON.stringify(body)).toBe(true);
  return body as T;
}

async function signIn(page: Page) {
  await page.goto("/sign-in");
  await page.getByLabel("Fictional email address").fill("builder@jobguard-v2.invalid");
  await page.getByLabel("What do you want to do?").selectOption("signin");
  await page.getByRole("button", { name: "Request code" }).click();
  const code = page.getByTestId("fixture-code");
  await expect(code).toHaveText(/^[0-9]{8}$/u);
  await page.getByLabel("Eight-digit code").fill(await code.innerText());
  await page.getByRole("button", { name: "Verify code" }).click();
  await expect(page).toHaveURL(/\/practice-company$/u);
}

function trackRequests(page: Page, origin: string) {
  const outside: string[] = [];
  const sends: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== origin) outside.push(url.href);
    if (request.method() === "POST" && /\/(delivery|send|execute|order|payment)(\/|$)/u.test(url.pathname)) sends.push(url.pathname);
  });
  return () => {
    expect(outside).toEqual([]);
    expect(sends).toEqual([]);
  };
}

const card = (page: Page) => page.locator("#site-progress");

async function capture(page: Page, name: string, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await card(page).scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await card(page).screenshot({ path: resolve(shots, `${name}-${width}.png`), animations: "disabled",
    style: "nextjs-portal, .rr-mobile-nav { display: none !important; }" });
}

test("the builder marks site work done on the page, the proof item and an approved extra included, and it stays after reload", async ({ page, baseURL }) => {
  const checkRequests = trackRequests(page, baseURL!);
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page);
  const { jobs } = await json<{ jobs: { id: string; title: string }[] }>(call(page, `/api/jobs?tenantId=${tenantId}`));
  const job = jobs.find(row => row.title === "Occupied-home kitchen splashback and hall decorating");
  expect(job).toBeDefined();
  const jobId = job!.id;
  const progress = `/api/v2-backend/jobs/${jobId}/site-progress`;
  // The seeded accepted job goes live the way the plan's Switch live does.
  await json(call(page, `/api/v2-backend/jobs/${jobId}/quotes/activation`,
    { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" }));
  const live = await json<View>(call(page, progress));
  expect(live.live).toBe(true);
  expect(live.items.filter(item => item.proofItem)).toHaveLength(1);

  // An approved "new work" extra joins the site work.
  const proposalId = randomUUID(), scopeItemId = randomUUID();
  const proposed = await json<{ variations: { id: string; currentRevisionId: string }[] }>(call(page, `/api/jobs/${jobId}/variations`, {
    version: "variation-command.v1", action: "propose", proposalId, scopeItemId, existingScopeItemId: null,
    lineageParentScopeItemId: null, description: extra, captureText: extra,
    price: { quantity: "1", unit: "item", unitRatePence: 4500, direction: "addition" } }));
  await json(call(page, `/api/jobs/${jobId}/variations`, { version: "variation-command.v1", action: "approve",
    variationId: proposalId, revisionId: proposed.variations.find(item => item.id === proposalId)!.currentRevisionId,
    approvalId: randomUUID(), attestation }));

  await page.goto(`/jobs/${jobId}/work`);
  const site = card(page);
  const items = live.items.length + 1;
  await expect(site.getByRole("status")).toContainText(`0 of ${items} done`);
  await expect(site.getByRole("heading", { name: extra })).toBeVisible();
  const proof = live.items.find(item => item.proofItem)!;
  const proofRow = site.getByRole("article").filter({ has: page.getByRole("heading", { name: proof.description, exact: true }) });
  await expect(proofRow.getByText("This one is done with its proof photo, in Proof of the work.")).toBeVisible();
  await expect(proofRow.getByRole("button")).toHaveCount(0);
  for (const width of widths) await capture(page, "before", width);

  await page.setViewportSize({ width: 360, height: 800 });
  const markable = [...live.items.filter(item => !item.proofItem).map(item => item.description), extra];
  for (const [index, description] of markable.entries()) {
    const button = site.getByRole("button", { name: `Mark done: ${description}`, exact: true });
    const box = await button.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await button.click();
    await expect(site.getByRole("status")).toContainText(`${index + 1} of ${items} done`);
  }
  // Every item but the proof item is done, so the handover still waits for the proof.
  await expect(site.getByRole("status")).toContainText("The handover can go once every item is done.");

  await page.reload();
  await expect(site.getByRole("status")).toContainText(`${markable.length} of ${items} done`);
  for (const description of markable) {
    const row = site.getByRole("article").filter({ has: page.getByRole("heading", { name: description, exact: true }) });
    await expect(row.getByText("Done", { exact: true })).toBeVisible();
    await expect(row.getByRole("button")).toHaveCount(0);
  }
  for (const width of widths) await capture(page, "after-reload", width);
  const saved = await json<View>(call(page, progress));
  expect(saved.items.filter(item => item.stage === "complete").map(item => item.proofItem)).toEqual(markable.map(() => false));
  expect(saved.allComplete).toBe(false);
  checkRequests();
});
