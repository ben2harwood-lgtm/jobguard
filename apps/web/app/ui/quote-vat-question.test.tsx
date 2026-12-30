import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { QuoteVatQuestion } from "./quote-vat-question";

it("CW-11c (pilot): asks once whether the builder is VAT-registered before a quote goes to a customer", () => {
  const html = renderToStaticMarkup(<QuoteVatQuestion onAnswered={() => {}}/>);
  expect(html).toContain("Before this quote goes to your customer: are you VAT-registered?");
  expect(html).toContain("Yes, add my VAT number");
  expect(html).toContain("No, I&#x27;m not VAT-registered");
  expect(html).not.toMatch(/practice|sandbox|synthetic/iu);
});
