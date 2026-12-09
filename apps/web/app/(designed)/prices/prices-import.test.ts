import { describe, expect, it } from "vitest";
import { importAttempt, importCommand, importProblemText, listProblemText } from "./prices-import";

const rate = { kind: "item" as const, name: "Double socket", trade: "Electrics" as const, unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 };

describe("V2-Q127 Add prices from a list", () => {
  it("sends the ready rows as one strict import command", () => {
    expect(importCommand("11111111-1111-4111-8111-111111111111", [rate])).toEqual({ version: "price-book-import.v1",
      importId: "11111111-1111-4111-8111-111111111111", rates: [rate] });
  });

  it("keeps the import id for the same rows, so a lost answer is replayed, and takes a new one for different rows", () => {
    let n = 0;
    const next = () => `id-${++n}`;
    const first = importAttempt(null, [rate], next);
    expect(importAttempt(first, [{ ...rate }], next)).toBe(first);
    expect(importAttempt(first, [{ ...rate, pencePerUnit: 6600 }], next).importId).toBe("id-2");
  });

  it("never says nothing was added when the answer is unclear, and names every list problem", () => {
    expect(importProblemText(undefined)).toContain("will not add them twice");
    expect(importProblemText("SOMETHING_ELSE")).toContain("could not confirm");
    expect(importProblemText("PRICE_BOOK_INVALID")).toContain("Nothing was added");
    for (const problem of ["empty", "too_long", "too_many_rows", "no_name_column", "no_price_column", "two_columns_for_one_field",
      "price_includes_vat", "vat_column", "unclosed_quote"] as const) expect(listProblemText(problem)).toMatch(/\.$/u);
  });
});
