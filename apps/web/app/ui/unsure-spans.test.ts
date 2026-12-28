import { describe, expect, it } from "vitest";
import { appendText, cleanClipSpans, editSpans, joinParts, MAX_UNSURE_SPANS, SpanBook } from "./unsure-spans";

const words = (text: string, spans: { start: number; end: number }[]) => spans.map(span => text.slice(span.start, span.end));

describe("Q134 unsure spans on the screen", () => {
  it("keeps only whole, in-bounds, ordered, non-overlapping spans from the speech answer (else none)", () => {
    expect(cleanClipSpans("Fit fifty", [{ start: 4, end: 9 }])).toEqual([{ start: 4, end: 9 }]);
    for (const bad of [[{ start: 4, end: 10 }], [{ start: -1, end: 2 }], [{ start: 2, end: 2 }], [{ start: 1.5, end: 3 }], [{ start: 4, end: 9 }, { start: 5, end: 6 }], "x", null])
      expect(cleanClipSpans("Fit fifty", bad)).toEqual([]);
    expect(cleanClipSpans("a".repeat(500), Array.from({ length: 300 }, (_, i) => ({ start: i, end: i + 1 })))).toHaveLength(MAX_UNSURE_SPANS);
  });
  it("joins phrases exactly like the take does (trimmed, empties dropped, missed marker) and moves each phrase's spans", () => {
    const joined = joinParts([{ text: "  Kitchen. ", spans: [] }, null, { text: "", spans: [] }, { text: " Fit fifty.", spans: [{ start: 5, end: 10 }] }], "(missed)");
    expect(joined.text).toBe("Kitchen. (missed) Fit fifty.");
    expect(words(joined.text, joined.spans)).toEqual(["fifty"]);
  });
  it("appends like the review box and keeps both sides' spans on their words", () => {
    const first = appendText("", [], "Fit fifty.", [{ start: 4, end: 9 }]);
    const second = appendText(first.text, first.spans, "Tile for hundred.", [{ start: 5, end: 8 }]);
    expect(second.text).toBe("Fit fifty. Tile for hundred.");
    expect(words(second.text, second.spans)).toEqual(["fifty", "for"]);
  });
  it("an edit before a span moves it; paste over, edits inside and deletes through drop it; edits after keep it", () => {
    const text = "Fit fifty sockets", spans = [{ start: 4, end: 9 }];
    const moved = editSpans(text, `Kitchen. ${text}`, spans);
    expect(words(`Kitchen. ${text}`, moved)).toEqual(["fifty"]);
    expect(editSpans(text, "Fit fifteen sockets", spans)).toEqual([]);
    expect(editSpans(text, "Fit 50 sockets", spans)).toEqual([]);
    expect(editSpans(text, "Fit sockets", spans)).toEqual([]);
    expect(editSpans(text, "Fit fifty", spans)).toEqual(spans);
    expect(editSpans(text, "Fit fifty sockets, £40 each", spans)).toEqual(spans);
    expect(editSpans(text, "X", spans)).toEqual([]);
    expect(editSpans(text, text, spans)).toEqual(spans);
  });
  it("a span only ever covers the same characters it was heard as", () => {
    const text = "at fifty and fifty", spans = [{ start: 3, end: 8 }, { start: 13, end: 18 }];
    for (const after of ["at fifty and fifty five", "and at fifty and fifty", "at fifty, and fifty", "at fifty an fifty", "at fiftyy and fifty"]) {
      const kept = editSpans(text, after, spans);
      for (const span of kept) expect(after.slice(span.start, span.end)).toBe("fifty");
    }
  });
  it("the book gives spans only for the exact words they belong to", () => {
    const book = new SpanBook();
    book.set("Fit fifty", [{ start: 4, end: 9 }]);
    expect(book.get("Fit fifty")).toEqual([{ start: 4, end: 9 }]);
    expect(book.get("Fit fifty ")).toEqual([]);
    for (let i = 0; i < 20; i++) book.set(`x${i}`, [{ start: 0, end: 1 }]);
    expect(book.get("Fit fifty")).toEqual([]);
  });
});
