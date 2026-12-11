// Q144 DF-13 (migration 2247): firm A/B proof for the words said for an extra.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "spoken extras": [["app.v2_variation_capture", "job_id"]],
};

export function register(helpers) {
  registerFirmChecks(helpers, "FL-Q144", families);
}
