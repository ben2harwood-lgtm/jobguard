// Q130 V2-DF-5 (migration 2237, was 2205): firm A/B proof for the accepted-quote material cost tables.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "material costs": [["app.v2_material_seed", "job_id"], ["app.v2_material_cost", "job_id"]],
};

export function register(helpers) {
  registerFirmChecks(helpers, "FL-DF5", families);
}
