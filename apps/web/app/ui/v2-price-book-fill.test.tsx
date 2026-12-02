import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { QuoteLine } from "@jobguard/core";
import { V2PriceBookFill } from "./v2-price-book-fill";

const line = (changes: Partial<QuoteLine> = {}): QuoteLine => ({ id: "00000000-0000-4000-8000-000000000001",
  scopeItemId: "00000000-0000-4000-8000-000000000002", scopeRevisionId: "00000000-0000-4000-8000-000000000003",
  description: "Fit double sockets", origin: "captured", included: true, exclusionReason: null, quantity: "6", unit: "each",
  unitRatePence: null, discountPercent: "0", taxTreatment: "standard_rate_20", rateProvenance: null, category: "Electrics", region: null, ...changes });

it("offers the price book only while a line has no price, and saves nothing itself", () => {
  const open = renderToStaticMarkup(<V2PriceBookFill lines={[line()]} onFill={() => undefined}/>);
  expect(open).toContain("Fill prices from your price book");
  expect(open).not.toContain("Save");
  expect(renderToStaticMarkup(<V2PriceBookFill lines={[line({ unitRatePence: 6_500, rateProvenance: "entered" })]} onFill={() => undefined}/>)).toBe("");
});

it("cannot start a fill while the quote is saving or previewing (desktop review on #1180)", () => {
  expect(renderToStaticMarkup(<V2PriceBookFill lines={[line()]} disabled onFill={() => undefined}/>)).toContain("<button disabled=\"\"");
  expect(renderToStaticMarkup(<V2PriceBookFill lines={[line()]} onFill={() => undefined}/>)).not.toContain("disabled");
});
