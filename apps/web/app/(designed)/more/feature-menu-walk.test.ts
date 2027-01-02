import { expect, it } from "vitest";
import { featureMenu } from "./feature-menu";

const jobId = "11111111-1111-4111-8111-111111111111";

// G1 walk: hired kit was reachable only inside a closed fold, and the firm details line promised a VAT field.
it("lists hired kit, and claims no VAT field for the firm details screen", () => {
  const items = featureMenu(jobId).flatMap(stage => stage.items);
  expect(items.find(item => item.label === "Hired kit")?.href).toBe(`/jobs/${jobId}/work#hire-items`);
  expect(items.find(item => item.label === "Your firm details")?.help).not.toContain("VAT");
});
