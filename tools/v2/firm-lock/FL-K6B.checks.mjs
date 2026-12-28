// K6B (migration 2198): firm A/B proof for the forwarded file a mail item keeps. The supplier document tables it is filed
// into are proved by FL-SUP (2356, carried over from this piece onto the main branch).
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "forwarded files": [["app.v2_inbound_attachment", "item_id"]],
};

export function register(helpers) {
  registerFirmChecks(helpers, "FL-K6B", families);
}
