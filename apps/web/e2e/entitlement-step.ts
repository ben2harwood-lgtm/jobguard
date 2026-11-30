import { expect, type Page } from "@playwright/test";

/** EP-CC-S2a: as the surveyor on /approvals/extras, record that the one priced extra on screen is additional work, so approval can go on. */
export async function recordAdditional(page: Page) {
  const step = page.getByTestId("entitlement");
  await step.getByLabel("Decision", { exact: true }).selectOption("additional");
  await step.getByLabel("Reason", { exact: true }).selectOption("not_on_order");
  await step.getByLabel(/^Why/u).fill("Fictional: this work is not on the order");
  await step.getByRole("button", { name: "Record decision" }).click();
  await expect(step.getByTestId("entitlement-outcome")).toHaveText("Additional work");
}
