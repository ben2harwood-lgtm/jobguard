// K6B (migration 2198): firm A/B proof for the supplier document tables a forwarded file is filed into.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "supplier documents": [
    ["app.supplier_document", "job_id"], ["app.supplier_document_version", "job_id"], ["app.supplier_document_intake", "job_id"],
    ["app.supplier_fact_proposal", "job_id"], ["app.supplier_fact_revision", "job_id"],
  ],
  "forwarded files": [["app.v2_inbound_attachment", "item_id"]],
};

export function register(helpers) {
  registerFirmChecks(helpers, "FL-K6B", families);
}
