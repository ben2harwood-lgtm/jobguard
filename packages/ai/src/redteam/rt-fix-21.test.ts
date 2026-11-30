import { describe, expect, it } from "vitest";
import { calculateNetLine, money, parseQuantity } from "@jobguard/core";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// RT-FIX-21 (V2 spoken-quote hardening for the voice demo). Each case failed before its fix.
const capture = (text: string) => parseCaptureFixture("s", text);
const lineTotalPence = (line: { quantity: string | null; unitPricePence: number | null }) => line.quantity === null || line.unitPricePence === null ? null
  : calculateNetLine(parseQuantity(line.quantity), money(line.unitPricePence)).pence;
const rows = (text: string) => capture(text).lines.map(line => ({ description: line.description.value, quantity: line.quantity.value, price: line.unitPricePence.value,
  total: lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) }));
const room = (text: string) => { const r = readSpokenJob("s", text); return r.lines.map(line => r.areas.find(area => area.key === line.areaKey)?.name.value); };

describe("RT-FIX-21 item 11 (P0, widened): a room sentence then one priced work sentence", () => {
  it.each([
    ["Kitchen. Fit six new doors, 120 pounds each.", "Kitchen", 72000],
    ["Kitchen. Remove the old units, 400 pounds.", "Kitchen", 40000],
    ["Kitchen. Fit a new worktop for 600 quid.", "Kitchen", 60000],
    ["Bathroom. Tile the floor, 12 square metres at 60 pounds a metre.", "Bathroom", 72000],
    ["Kitchen. Fit six doors at fifty pounds each.", "Kitchen", 30000],
  ] as const)("%s gives one priced row in its room", (text, name, total) => {
    const lines = rows(text);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.total).toBe(total);
    expect(lines[0]!.description).not.toMatch(/^Kitchen|^Bathroom|\d|pounds|quid/u);
    expect(room(text)).toEqual([name]);
  });
});
