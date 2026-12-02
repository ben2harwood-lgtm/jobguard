import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { describe, expect, it } from "vitest";
import { amountAccounting } from "./amount-accounting.js";
import { readers, transcriptCases } from "./no-punctuation.js";

describe("RT-FIX-19 golden amount accounting", () => {
  it("rejects lost and duplicated fixed amounts and duplicated correction/price questions", () => {
    const text = "fit door £100";
    const output = parseCaptureFixture("accounting", text);
    output.lines.push(structuredClone(output.lines[0]!));
    expect(amountAccounting(output, text).issues).not.toEqual([]);
    for (const line of output.lines) line.unitPricePence.value = null;
    expect(amountAccounting(output, text).issues).not.toEqual([]);
    output.questions = ["A spoken correction was made: £100", "Confirm price: £100"].map(value => ({
      question: { value, provenance: { kind: "inferred" as const, note: "mutation" } },
    }));
    expect(amountAccounting(output, text).issues).not.toEqual([]);
  });
  for (const row of transcriptCases()) {
    it(row.id, () => {
      for (const [name, read] of Object.entries(readers)) {
        const output = read(row.text);
        const sum = amountAccounting(output, row.text);
        expect(sum.issues, name).toEqual([]);
        expect(sum.fixed + sum.open, name).toBe(sum.said);
        expect(sum.fixedPence + sum.openPence, name).toBe(sum.saidPence);
      }
    });
  }
});
