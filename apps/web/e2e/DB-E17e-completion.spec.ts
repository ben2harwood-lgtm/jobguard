import { expect, test, type Page } from "@playwright/test";

// DB-E17e What a finishing photo shows. Browser transport fixture; the command and stored-byte read are covered by ENT-8a-possible-extras.
test.use({ locale: "en-GB" });
const job = "00000000-0000-4000-8000-000000000001", photo = "00000000-0000-4000-8000-000000000002", note = "00000000-0000-4000-8000-000000000003";
const source = { evidenceId: photo, sha256: "c".repeat(64), objectVersion: "stored-photo-version", mediaKind: "completion_photo", photoTags: ["Fictional new vent", "Fictional old vent removed"], capturedAt: "2026-11-04T05:00:00Z" };

async function check(page: Page, name: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), name).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), name).toBe(true);
    if (process.env.DB_E17E_SCREENSHOTS) await page.screenshot({ path: `${process.env.DB_E17E_SCREENSHOTS}/${name}-${width}.png`, fullPage: true });
  }
}

test("say what a photo shows, then pick words from a note", async ({ page }) => {
  const sent: Record<string, unknown>[] = [];
  await page.route(`**/api/contractor/jobs/${job}/possible-extras/evidence`, route => route.fulfill({ json: { version: "observation-evidence.v1", items: [source, { ...source, evidenceId: note, mediaKind: "completion_note", photoTags: [] }] } }));
  await page.route(`**/api/contractor/jobs/${job}/possible-extras/observations`, route => { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 201, json: { observationId: photo, evaluation: {} } }); });
  await page.goto("/admin/contractor");
  await page.getByRole("button", { name: "Start generated contractor practice", exact: true }).click();
  await expect(page.getByTestId("contractor-revision")).toHaveText("0");
  await page.goto(`/office/jobs/${job}/completion`);
  await page.getByLabel(/^Photo 1/).check();
  await page.getByLabel("Fictional new vent").check();
  await page.getByLabel("Work code, copied from the order").fill("FIT-VENT");
  await check(page, "photo");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved. Photo 1 shows Fictional new vent, for FIT-VENT.");
  expect(sent[0]).toMatchObject({ evidenceId: photo, workIdentity: "FIT-VENT", locator: { kind: "photo_tag", tag: "Fictional new vent" } });
  await check(page, "saved");
  await page.getByRole("button", { name: "Record another" }).click();
  await page.getByLabel(/^Note 1/).check();
  const box = page.getByLabel(/Paste the note exactly/);
  await box.fill("new vent");
  await box.press("End");
  for (let letter = 0; letter < 4; letter++) await box.press("Shift+ArrowLeft");
  await expect(page.getByText("You picked: “vent”")).toBeVisible();
  await page.getByLabel("Work code, copied from the order").fill("FIT-VENT");
  await check(page, "note");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved. Note 1 says “vent”, for FIT-VENT.");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("What does this note say?");
  expect(sent[1]).toMatchObject({ sourceText: "new vent", locator: { kind: "text_span", quote: "vent", start: 4, end: 8 } });
});
