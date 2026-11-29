import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let browser, origin, storageState, jobId;
before(async () => {
  browser = await launchV2Browser();
  ({ origin, storageState, jobId } = await signInOnce(browser));
});
after(async () => browser?.close());

for (const width of [360, 1280]) {
  test(`crew draft and task saves are independent at ${width}px`, { timeout: 120_000 }, async () => {
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      const planUrl = `${origin}/api/v2-backend/jobs/${jobId}/work-plan`;
      const crewUrl = `${origin}/api/v2-backend/crew`;
      await page.route(crewUrl, route => route.request().method() === "GET" ? route.abort() : route.continue());
      await page.goto(`${origin}/jobs/${jobId}/work`);

      const plan = page.getByRole("main").locator("#work-plan");
      const task = plan.getByRole("article").filter({ has: page.getByRole("heading", { name: /Protect and prepare/u }) });
      const edit = () => task.getByRole("button", { name: "Edit task Protect and prepare" }).click();
      const openCrew = () => task.getByRole("button", { name: "Add someone" }).click();
      const saveTask = () => Promise.all([
        page.waitForResponse(response => response.url() === planUrl && response.request().method() === "POST"),
        task.getByRole("button", { name: "Save task" }).click(),
      ]);
      const addPanel = task.getByRole("group", { name: "Add a crew member" });

      await edit();
      await openCrew();
      await expect(addPanel.getByRole("button", { name: "Add to crew" })).toBeDisabled();
      // Required fields are blank and the email has a type error. The task can still save.
      await addPanel.getByLabel("Email (optional, ends in .invalid)").fill("unfinished");
      await task.getByLabel("Duration (minutes)").fill(width === 360 ? "93" : "94");
      const [changes] = await saveTask();
      assert.ok(changes.ok(), await changes.text());
      assert.equal(changes.request().postDataJSON().changes.durationMinutes, width === 360 ? 93 : 94);
      await expect(task.getByText(/(?:93|94) min/u)).toBeVisible();

      await edit();
      await expect(task.getByText("Your crew could not load.", { exact: false })).toBeVisible();
      await openCrew();
      const name = `Jordan Fictional ${randomUUID().slice(0, 8)}`;
      await addPanel.getByLabel("Name", { exact: true }).fill(name);
      await addPanel.getByLabel("Trade", { exact: true }).fill("Electrician");
      await addPanel.getByLabel("Phone (made-up practice number)").fill("07700 900123");
      const [added] = await Promise.all([
        page.waitForResponse(response => response.url() === crewUrl && response.request().method() === "POST"),
        addPanel.getByRole("button", { name: "Add to crew" }).click(),
      ]);
      assert.equal(added.status(), 201, await added.text());
      const { crewId } = await added.json();
      const picker = task.getByRole("combobox", { name: "Crew member" });
      await expect(picker).toBeDisabled();
      await expect(picker).toHaveValue(crewId);

      const [assigned] = await saveTask();
      assert.ok(assigned.ok(), await assigned.text());
      assert.equal(assigned.request().postDataJSON().changes.assigneeRef, crewId);
      await page.unroute(crewUrl);
      await page.reload();
      await expect(task.getByText(name, { exact: false })).toBeVisible();
    } finally {
      await context.close();
    }
  });
}
