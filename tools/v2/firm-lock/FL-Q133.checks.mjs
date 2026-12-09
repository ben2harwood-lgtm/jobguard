// Q133 VAT safety gate (migration 2234): firm A/B proof for the per-issue standard-rated checklist.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "invoice VAT checklist": [["app.v2_invoice_vat_checklist", "job_id"]],
};

export function register(helpers) {
  registerFirmChecks(helpers, "FL-Q133", families);
}
