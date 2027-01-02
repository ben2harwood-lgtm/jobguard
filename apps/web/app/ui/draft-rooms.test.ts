import { describe, expect, it } from "vitest";
import { byRoom, draftPriceLabel, draftTotal, reviewRows, type DraftRow } from "./draft-rooms";
import type { ReviewCaptureResult } from "./review-proposal";

const row = (id: string, room: string, unitPricePence: number | null, disposition = "proposed", quantity: string | null = "1"): DraftRow =>
  ({ id, description: `Work ${id}`, quantity, unitPricePence, room, disposition });

describe("V2-SQ-N draft rows by room", () => {
  it("groups rows by room in the order first spoken, with the whole job last, and leaves out removed rows", () => {
    const rows = [row("a", "Kitchen", 10000), row("b", "Whole job", 5000), row("c", "Bathroom", null), row("d", "Kitchen", 2500),
      row("e", "Hall", 100, "dismissed")];
    expect(byRoom(rows).map(group => [group.room, group.rows.map(r => r.id)])).toEqual([
      ["Kitchen", ["a", "d"]], ["Bathroom", ["c"]], ["Whole job", ["b"]],
    ]);
  });

  it("totals the priced rows with the quote's line rule and counts the rows still needing a price", () => {
    const total = draftTotal([row("a", "Kitchen", 10000, "proposed", "2"), row("b", "Kitchen", null), row("c", "Hall", 999, "dismissed")]);
    expect(total).toEqual({ pence: 20000, counted: 2, unpriced: 1, complete: false });
  });

  it("starts from the saved review when there is one, else from the draft", () => {
    const line = { id: "11111111-1111-4111-8111-111111111111", scopeItemId: "22222222-2222-4222-8222-222222222222",
      description: { value: "Paint walls" }, quantity: { value: "1" }, unit: { value: null }, unitPricePence: { value: 20000 },
      room: "Lounge", category: "Decorating", sourceExcerpt: "Paint walls" };
    const draft = { proposal: { title: "Job", lines: [line], questions: [] }, review: null } as unknown as ReviewCaptureResult;
    expect(reviewRows(draft)).toEqual([{ id: line.id, description: "Paint walls", quantity: "1", unitPricePence: 20000, room: "Lounge", disposition: "proposed" }]);
    const saved = { ...draft, review: { lines: [{ id: line.id, description: "Paint all walls", quantity: "2", unitPricePence: 15000, room: "Lounge",
      disposition: "accepted" }] } } as unknown as ReviewCaptureResult;
    expect(reviewRows(saved)).toEqual([{ id: line.id, description: "Paint all walls", quantity: "2", unitPricePence: 15000, room: "Lounge", disposition: "accepted" }]);
  });
  it("shows rows saved under the old fixed labels as the whole job, as the review screen does", () => {
    const saved = { proposal: { title: "Job", lines: [], questions: [] }, review: { lines: [
      { id: "a", description: "Old row", quantity: "1", unitPricePence: 100, room: "Practice job", category: "Work", disposition: "accepted" },
      { id: "b", description: "Named room", quantity: "1", unitPricePence: 100, room: "Practice job", category: "Tiling", disposition: "accepted" },
    ] } } as unknown as ReviewCaptureResult;
    expect(reviewRows(saved).map(row => row.room)).toEqual(["Whole job", "Practice job"]);
  });
  it("QD-07: shows the line total and labels the rate 'each' when a quantity multiplies it", () => {
    expect(draftPriceLabel({ quantity: "6", unitPricePence: 5000 })).toBe("£300.00 (6 × £50.00 each)");
    expect(draftPriceLabel({ quantity: "1", unitPricePence: 20000 })).toBe("£200.00");
    expect(draftPriceLabel({ quantity: "2.5", unitPricePence: 1000 })).toBe("£25.00 (2.5 × £10.00 each)");
    expect(draftPriceLabel({ quantity: null, unitPricePence: 5000 })).toBe("£50.00");
    expect(draftPriceLabel({ quantity: "six", unitPricePence: 5000 })).toBe("£50.00 each");
    expect(draftPriceLabel({ quantity: "6", unitPricePence: null })).toBe("Price needed");
    expect(draftPriceLabel({ quantity: "1", unitPricePence: 123456 })).toBe("£1,234.56");
  });
});
