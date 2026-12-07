import { describe, expect, it } from "vitest";
import { dayworkCanonical, dayworkCommandV1, dayworkDescription, priceDaywork } from "./v2-daywork.js";

const sheet = { workDate: "2026-12-07",
  labour: [{ who: "Fictional joiner", hours: "7.5", ratePence: 3250 }, { who: "Fictional labourer", hours: "0.25", ratePence: 1999 }],
  materials: [{ description: "Fictional timber", quantity: "3", unit: "length", unitPricePence: 1234 },
    { description: "Fictional screws", quantity: "1.5", unit: "box", unitPricePence: 333 }] };

describe("V2-F7 daywork sheet pricing", () => {
  it("prices each line as quantity × rate to the penny and sums exactly", () => {
    const priced = priceDaywork(sheet);
    // 7.5 × £32.50 = £243.75; 0.25 × £19.99 = £4.9975 → £5.00 (half-even); 3 × £12.34 = £37.02; 1.5 × £3.33 = £4.995 → £5.00.
    expect(priced.labour.map(line => line.pence)).toEqual([24375, 500]);
    expect(priced.materials.map(line => line.pence)).toEqual([3702, 500]);
    expect([priced.labourPence, priced.materialsPence, priced.totalPence]).toEqual([24875, 4202, 29077]);
    expect(dayworkDescription(2, priced)).toBe("Daywork 2026-12-07, sheet version 2: labour 7.75 h £248.75, materials £42.02, total £290.77");
  });
  it("hashes the sheet id, version and every priced line", () => {
    const priced = priceDaywork(sheet);
    const base = dayworkCanonical("11111111-1111-4111-8111-111111111111", 1, priced);
    expect(dayworkCanonical("11111111-1111-4111-8111-111111111111", 2, priced)).not.toBe(base);
    expect(dayworkCanonical("11111111-1111-4111-8111-111111111111", 1, priceDaywork({ ...sheet, note: "Fictional" }))).not.toBe(base);
    expect(dayworkCanonical("11111111-1111-4111-8111-111111111111", 1, priceDaywork(sheet))).toBe(base);
  });
  it("refuses an empty sheet, bad hours, a bad date and unknown fields", () => {
    expect(() => priceDaywork({ workDate: "2026-12-07", labour: [], materials: [] })).toThrow(/at least one line/u);
    for (const value of ["0", "24.01", "7.333", "-1", "abc"]) {
      expect(() => priceDaywork({ ...sheet, labour: [{ who: "x", hours: value, ratePence: 1 }] })).toThrow();
    }
    expect(() => priceDaywork({ ...sheet, workDate: "2026-02-30" })).toThrow();
    expect(() => priceDaywork({ ...sheet, extra: 1 })).toThrow();
    expect(() => priceDaywork({ ...sheet, labour: [{ who: "x", hours: "1", ratePence: 1.5 }] })).toThrow();
  });
  it("takes create and revise commands only", () => {
    expect(dayworkCommandV1.safeParse({ version: "v2-daywork-command.v1", action: "create", commandId: "11111111-1111-4111-8111-111111111111", sheet }).success).toBe(true);
    expect(dayworkCommandV1.safeParse({ version: "v2-daywork-command.v1", action: "revise", commandId: "11111111-1111-4111-8111-111111111111",
      sheetId: "11111111-1111-4111-8111-111111111112", expectedVersion: 0, sheet }).success).toBe(false);
    expect(dayworkCommandV1.safeParse({ version: "v2-daywork-command.v1", action: "approve", commandId: "11111111-1111-4111-8111-111111111111" }).success).toBe(false);
  });
});
