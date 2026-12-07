// F7 (migration 2199): firm A/B proof for daywork sheets and their versions.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "daywork sheets": [["app.v2_daywork_sheet", "job_id"], ["app.v2_daywork_sheet_version", "job_id"]],
};

export function register(helpers) {
  registerFirmChecks(helpers, "FL-F7", families);
}
