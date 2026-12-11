import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { penceToPounds, poundsToPence, RateRow } from "./crew-cost-rates";

describe("Q129 crew day rates", () => {
  it("reads pounds to whole pence exactly and refuses anything it would have to guess or round", () => {
    expect(["180", "180.5", "180.50", "£180.05", " 0 "].map(poundsToPence)).toEqual([18000, 18050, 18050, 18005, 0]);
    expect(["", "180.505", "-1", "1,800", "abc", "100000.01"].map(poundsToPence)).toEqual([null, null, null, null, null, null]);
    expect([penceToPounds(18005), penceToPounds(0)]).toEqual(["£180.05", "£0.00"]);
  });
  it("tells two people with the same name apart by trade and phone, in the row and the input's label", () => {
    vi.stubGlobal("React", React);
    const row = (detail: string) => renderToStaticMarkup(<RateRow crewId="c" name="Alex" detail={detail} rate={undefined} saved={() => {}}/>);
    const [tiler, sparky] = [row("Tiler · 07700 900123"), row("Electrician · 07700 900456")];
    expect(tiler).toContain("Day rate (£, ex-VAT) for Alex, Tiler · 07700 900123");
    expect(sparky).toContain("Day rate (£, ex-VAT) for Alex, Electrician · 07700 900456");
    expect(tiler).not.toBe(sparky);
    vi.unstubAllGlobals();
  });
});
