import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { candidateM1TaxPolicy, money } from "@jobguard/core";
import { expect, it } from "vitest";
import { DayworkLines, dayworkForExtra, extraPriceWords } from "./extras";

it.each([
  [14000, "£140.00 plus VAT £28.00 · total £168.00", "£168.00"],
  [5000, "£50.00 plus VAT £10.00 · total £60.00", "£60.00"],
  [1234, "£12.34 plus VAT £2.47 · total £14.81", "£14.81"],
  [-2500, "−£25.00 plus VAT −£5.00 · total −£30.00", "−£30.00"],
  [150000, "£1,500.00 plus VAT £300.00 · total £1,800.00", "£1,800.00"],
])("renders the price and approval wording for %i pence", (pence, expectedPrice, total) => {
  const { price, approval } = extraPriceWords(pence, 1);
  const html = renderToStaticMarkup(<><p>{price}</p><button>{approval}</button></>);
  expect(html).toContain(`Revision 1 · ${expectedPrice}`);
  expect(html).toContain(`<button>Approve revision 1 for ${total} including VAT</button>`);
});

it("uses the invoice tax policy for an amount that needs rounding", () => {
  const vat = candidateM1TaxPolicy.calculateGroup(money(1234), "standard_rate_20");
  const formattedVat = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(vat.pence / 100);
  expect(extraPriceWords(1234, 1).price).toContain(`plus VAT ${formattedVat}`);
});

// V2-F7, Desktop Codex P1: the customer sees every line of the exact sheet version before approving its extra.
const sheet = { variationId: "11111111-1111-4111-8111-111111111111", revision: 2, hash: "a".repeat(64), sheetVersion: 2, workDate: "2026-12-07",
  labour: [{ who: "Fictional joiner", hours: "7.5", ratePence: 3250, pence: 24375 }],
  materials: [{ description: "Fictional timber", quantity: "3", unit: "length", unitPricePence: 1234, pence: 3702 }],
  note: "Extra shelf", labourPence: 24375, materialsPence: 3702, totalPence: 28077 };
const extra = { id: sheet.variationId, revision: 2, hash: sheet.hash, description: "Daywork 2026-12-07, sheet version 2: labour 7.5 h £243.75, materials £37.02, total £280.77" };

it("shows every line of a daywork sheet with its prices", () => {
  const html = renderToStaticMarkup(<DayworkLines sheet={sheet}/>);
  for (const text of ["Daywork 2026-12-07 · sheet version 2", "Fictional joiner: 7.5 h at £32.50 an hour = £243.75",
    "Fictional timber: 3 length at £12.34 = £37.02", "Note: Extra shelf", "Labour £243.75 · Materials £37.02 · Sheet total £280.77 before VAT"]) {
    expect(html).toContain(text);
  }
});

it("offers approval of a daywork extra only with the lines of its exact revision on screen", () => {
  expect(dayworkForExtra(extra, [sheet])).toEqual({ sheet, approvable: true });
  expect(dayworkForExtra({ ...extra, revision: 3 }, [sheet]).approvable).toBe(false);
  expect(dayworkForExtra({ ...extra, hash: "b".repeat(64) }, [sheet]).approvable).toBe(false);
  expect(dayworkForExtra(extra, [])).toEqual({ sheet: undefined, approvable: false });
  expect(dayworkForExtra({ ...extra, description: "Extra socket in the kitchen" }, [])).toEqual({ sheet: undefined, approvable: true });
});
