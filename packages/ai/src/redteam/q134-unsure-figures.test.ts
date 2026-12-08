import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { cleanUnsureSpans, unsureQuestion } from "../unsure-figures.js";

// Q134 (plan rev 2): figure words heard with low confidence arrive as note spans; any saved figure citing one opens with
// a question. No spans = today's reading exactly.
const sourceId = "00000000-0000-4000-8000-000000000001";
const spanOf = (text: string, word: string, from = 0) => { const at = text.indexOf(word, from); return { start: at, end: at + word.length }; };
async function both(text: string, unsure?: { start: number; end: number }[]) {
  const options = unsure ? { unsure } : undefined;
  return { capture: await extractCaptureFixture(sourceId, text, "q134", options), reader: readSpokenJob(sourceId, text, options) };
}

describe("Q134 an unsure figure is never saved", () => {
  it("an unsure count opens the row, so no line total is kept (plan C1)", async () => {
    const text = "Fit fifteen sockets at £40 each.";
    const { capture, reader } = await both(text, [spanOf(text, "fifteen")]);
    for (const lines of [capture.lines, reader.lines]) for (const line of lines) { expect(line.unitPricePence.value).toBeNull(); expect(line.quantity.value).toBeNull(); }
    expect(capture.questions.map(item => item.question.value)).toContain("Did you say “fifteen” or “fifty” for “Fit fifteen sockets”? The recording was unclear, so the figure is not kept.");
    expect(reader.questions.map(item => item.text)).toContain("Did you say “fifteen” or “fifty” for “Fit fifteen sockets”? The recording was unclear, so the figure is not kept.");
  });
  it("an unsure price opens only its own row", async () => {
    const text = "Fit the door, fifty pounds. Paint the hall, £200.";
    const { capture, reader } = await both(text, [spanOf(text, "fifty")]);
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null, 20000]);
    expect(reader.lines.map(line => line.unitPricePence.value)).toEqual([null, 20000]);
  });
  it("an unsure room price is dropped and asked", async () => {
    const text = "Fit the door £100. Kitchen all in £500.";
    const { reader } = await both(text, [spanOf(text, "£500")]);
    expect(reader.areaPrices).toEqual([]);
    expect(reader.questions.map(item => item.text).join("\n")).toMatch(/Check “£500”/u);
  });
  it("an unsure word that is not a figure changes nothing", async () => {
    const text = "Fit the door, fifty pounds.";
    expect(await both(text, [spanOf(text, "door")])).toEqual(await both(text));
  });
  it("no spans, empty spans and out-of-bounds spans read exactly as today (plan C7)", async () => {
    const text = "Kitchen. Fit new worktop, £600. Hall, paint the walls, three hundred pounds.";
    const today = await both(text);
    expect(await both(text, [])).toEqual(today);
    expect(await both(text, [{ start: -1, end: 3 }, { start: 5, end: 5 }, { start: 0, end: text.length + 1 }, { start: 1.5, end: 3 }])).toEqual(today);
  });
  it("a span over the whole note opens every figure and changes nothing else (plan C5)", async () => {
    const text = "Fit the door £100. Fit the window, £250. Kitchen all in £500.";
    const today = await both(text), all = await both(text, [{ start: 0, end: text.length }]);
    for (const key of ["capture", "reader"] as const) {
      expect(all[key].lines.map(line => line.description.value)).toEqual(today[key].lines.map(line => line.description.value));
      expect(all[key].lines.every(line => line.unitPricePence.value === null)).toBe(true);
    }
    expect(all.reader.areaPrices).toEqual([]);
    const before = today.capture.questions.map(item => item.question.value);
    expect(all.capture.questions.map(item => item.question.value).slice(0, before.length)).toEqual(before);
  });
  it("200 one-character spans on a long note stay fast and every question fits the cap (plan C5, C6)", async () => {
    const text = `${"Fit the door £100. ".repeat(2_600)}`.slice(0, 49_990);
    const spans = Array.from({ length: 200 }, (_, index) => ({ start: index * 19 + 13, end: index * 19 + 14 }));
    const start = performance.now();
    const reader = readSpokenJob(sourceId, text, { unsure: spans });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(reader.questions.length).toBeLessThanOrEqual(200);
    expect(unsureQuestion("x".repeat(900), "y".repeat(900)).length).toBeLessThanOrEqual(500);
  });
  it("spans are cleaned: sorted, merged, capped at 200", () => {
    expect(cleanUnsureSpans("abcdefgh", [{ start: 4, end: 6 }, { start: 0, end: 2 }, { start: 1, end: 3 }])).toEqual([{ start: 0, end: 3 }, { start: 4, end: 6 }]);
    expect(cleanUnsureSpans("x".repeat(1_000), Array.from({ length: 300 }, (_, i) => ({ start: i * 3, end: i * 3 + 1 })))).toHaveLength(200);
  });
});

describe("Q134 re-check (second review P1, P3)", () => {
  it.each([
    ["Tile the floor, 12 square metres at £40 per square metre.", "12"],
    ["Tile the floor, 30 square metres at £8 per square metre.", "30"],
    ["Tile the floor, twelve square metres at £40 per square metre.", "twelve"],
  ])("an unsure measured count opens the row in both readers: %s", async (text, count) => {
    const plain = await both(text);
    expect(plain.capture.lines.some(line => line.unitPricePence.value !== null)).toBe(true);
    const { capture, reader } = await both(text, [spanOf(text, count)]);
    for (const lines of [capture.lines, reader.lines]) for (const line of lines) expect(line.unitPricePence.value).toBeNull();
    expect(capture.questions.map(item => item.question.value).join(" ")).toContain(`“${count}”`);
  });
  it("an unsure figure after the price never opens a measured row's count", async () => {
    const text = "Tile the floor, 12 square metres at £40 per square metre. Paint the hall, £200.";
    const { capture } = await both(text, [spanOf(text, "£200")]);
    expect(capture.lines.find(line => /floor/u.test(line.description.value))!.unitPricePence.value).not.toBeNull();
  });
  it("only a bare teen/ty figure gets the either/or wording, keeping the pound sign", () => {
    expect(unsureQuestion("£50", "Fit the door")).toBe("Did you say “£50” or “£15” for “Fit the door”? The recording was unclear, so the figure is not kept.");
    expect(unsureQuestion("£150.50", "Fit the door")).toBe("Check “£150.50” for “Fit the door”: the recording was unclear, so the figure is not kept.");
    expect(unsureQuestion("fifty", "Fit the door")).toBe("Did you say “fifty” or “fifteen” for “Fit the door”? The recording was unclear, so the figure is not kept.");
  });
});
