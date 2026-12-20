import { describe, expect, it } from "vitest";
import { keyedRows, type SqStCase } from "./sq-st-regression.js";

// SQ-23: the regression check reads each saved row against its own work's figures, not the whole quote's.
const item: SqStCase = { id: "sq-23", text: "", status: "pass", truth: [
  { work: "roof", total_pence: 134000, rate_pence: null },
  { work: "fascias", total_pence: 49000, rate_pence: null },
  { work: "Velux", total_pence: null, rate_pence: 8500, also_ok_pence: [17000] },
  { work: "patio slabs", total_pence: 209000, rate_pence: 9500 },
] };

describe("SQ-23 each row is matched to its own work", () => {
  it("matches the work word in any case, singular or plural", () => {
    expect(keyedRows(item, "Strip and re-felt the garage roof").map(t => t.work)).toEqual(["roof"]);
    expect(keyedRows(item, "Replace the fascia").map(t => t.work)).toEqual(["fascias"]);
    expect(keyedRows(item, "Fit two velux windows").map(t => t.work)).toEqual(["Velux"]);
  });
  it("a work of several words needs every word in the row", () => {
    expect(keyedRows(item, "Lay the patio slabs out the back").map(t => t.work)).toEqual(["patio slabs"]);
    expect(keyedRows(item, "Clean the patio")).toEqual([]);
  });
  it("a row naming two keyed works may carry either's figures; a row naming none falls back to the whole quote", () => {
    expect(keyedRows(item, "Roof and fascias together").map(t => t.work)).toEqual(["roof", "fascias"]);
    expect(keyedRows(item, "Skip hire")).toEqual([]);
  });
});
