import { describe, expect, it } from "vitest";
import { penceToPounds, poundsToPence } from "./crew-cost-rates";

describe("Q129 crew day rates", () => {
  it("reads pounds to whole pence exactly and refuses anything it would have to guess or round", () => {
    expect(["180", "180.5", "180.50", "£180.05", " 0 "].map(poundsToPence)).toEqual([18000, 18050, 18050, 18005, 0]);
    expect(["", "180.505", "-1", "1,800", "abc", "100000.01"].map(poundsToPence)).toEqual([null, null, null, null, null, null]);
    expect([penceToPounds(18005), penceToPounds(0)]).toEqual(["£180.05", "£0.00"]);
  });
});
