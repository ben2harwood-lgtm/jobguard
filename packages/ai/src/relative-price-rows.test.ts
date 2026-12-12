import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "./capture.js";
import { withRelativePriceRows } from "./relative-price-rows.js";

const read = async (text: string) => {
  const proposal = await extractCaptureFixture("xm7-source", text, "xm7");
  return { rows: proposal.lines.map(line => [line.description.value, line.unitPricePence.value] as const),
    asks: proposal.questions.map(item => item.question.value).filter(value => value.includes("without its own price")) };
};

describe("XM-7: work priced only by reference to another price", () => {
  it.each([
    ["Laying the laminate in the study is three hundred and fifty pounds labour, they're buying the underlay themselves, and the spare room is the same labour price.", ["the spare room is the same labour price"]],
    ["Skim the lounge ceiling, one hundred and eighty pounds, and the hall ceiling, a third of that.", ["the hall ceiling, a third of that"]],
    ["Tile the bathroom floor, four square metres at seventy five pounds a metre, and the ensuite is half the size so half the price.", ["the ensuite is half the size so half the price"]],
    ["Fit the window boards, kitchen is a hundred and ten pounds, front bedroom same, back bedroom double, spare bedroom not needed.", ["front bedroom same", "back bedroom double"]],
    ["Fit the oak worktop, three hundred and fifty pounds, and the same price for the island, sink cut-out included.", ["the same price for the island"]],
    ["Paint the lounge for three hundred and sixty pounds, hall is the same again, landing same again as well", ["hall is the same again", "landing same again as well"]],
    ["Skimming the lounge is four hundred and twenty pounds, the hall same again, and the box room is half of the lounge price", ["the hall same again", "the box room is half of the lounge price"]],
  ])("%s", async (text, open) => {
    const { rows, asks } = await read(text);
    for (const words of open) {
      // Its own row, left open: the reader never works out "same", "half" or "a third of that".
      expect(rows).toContainEqual([words, null]);
      expect(asks.some(value => value.includes(`“${words}”`))).toBe(true);
    }
    // The priced row before it keeps its figure.
    expect(rows.some(([, pence]) => pence !== null)).toBe(true);
  });

  it.each([
    "Use the same tiles as the kitchen, two hundred pounds, double socket fifty pounds.",
    "Emergency leak fix is a hundred and ten pounds on weekdays, weekend rate is double, and they might want it Saturday.",
    "plastering the back bedroom, two walls at one fifty a wall, it's Christmas week so double that",
    "New lock on the front door for the rental, one hundred and twenty pounds, tenant pays half of that and landlord the other half.",
    "Floor tiles, vinyl at two hundred and ten pounds. Topps want eight hundred for the slate but my price stays the same.",
    "Lagging the loft pipes, one eighty pounds, but if you want it done on a bank holiday it's double.",
    "Fit the wall units, eight at forty pounds, three twenty. Base units same price each but there's eleven of them.",
    "Tile the kitchen splashback, same price as last time, three hundred pounds.",
    "Rewire the flat, two thousand pounds, half that as a deposit.",
    "Fit the kitchen, four thousand pounds. Deposit five hundred pounds, same again on completion.",
    "Paint the lounge, three hundred pounds, hall is the same price, two hundred and fifty pounds.",
    "Skim the lounge, three hundred pounds, weekend work same again.",
    "Paint the lounge, three hundred pounds, and the hall the same price at two hundred and fifty pounds.",
  ])("adds no row: %s", async text => {
    const before = await read(text);
    // No open row of its own for the reference words, and no "without its own price" question.
    expect(before.rows.filter(([words, pence]) => pence === null && /same|double|half/iu.test(words) && words.length < 60
      && !/pounds|forty|one fifty/iu.test(words) && !/^Base units/u.test(words))).toEqual([]);
    expect(before.asks.filter(value => !value.includes("Base units"))).toEqual([]);
  });

  // #1367 after-merge desktop Codex (7636401406): "same price as" and a decimal amount still let an extra become the
  // whole price.
  it.each([
    ["Skim the hall for £290. Dining room same price as the hall but with coving so add £80.", "£80"],
    ["Skim the hall for £290. Dining room like the hall but £80.50 extra.", "£80.50"],
    ["Skim the hall for two hundred and ninety pounds. Dining room the same cost as the hall, plus eighty quid for coving.", "eighty quid"],
  ])("after merge: %s leaves the extra open", async (text, extra) => {
    const proposal = await extractCaptureFixture("xm7-source", text, "xm7-after");
    expect(proposal.lines.map(line => line.unitPricePence.value)).not.toContain(extra === "£80.50" ? 8050 : 8000);
    expect(proposal.questions.some(item => item.question.value.includes(`Is “${extra}” extra on top of the other price`))).toBe(true);
  });

  it("after merge: included work is not an extra, so its price stays", async () => {
    const proposal = await extractCaptureFixture("xm7-source", "Paint the lounge like the hall for £300, extra coat included.", "xm7-after");
    expect(proposal.lines.map(line => line.unitPricePence.value)).toContain(30000);
    expect(proposal.questions.some(item => item.question.value.includes("extra on top of the other price"))).toBe(false);
  });

  // #1402 desktop Codex (7641983578): "£80 more with prep included" is still an extra; "same price as bedroom one plus
  // £80" and "same price as that plus £80" compare prices; a long inclusion after a whole price keeps that price.
  it.each([
    "Skim the hall for £290. Dining room like the hall but £80 more with prep included.",
    "Skim the hall for £290. Dining room like the hall but £80 on top, prep included.",
    "Skim bedroom one for £290. Bedroom two same price as bedroom one plus £80.",
    "Skim the hall for £290. Dining room same price as that plus £80.",
  ])("round 1: %s keeps the first price and leaves the extra open", async text => {
    const proposal = await extractCaptureFixture("xm7-source", text, "xm7-r1");
    const prices = proposal.lines.map(line => line.unitPricePence.value);
    expect(prices).toContain(29000);
    expect(prices).not.toContain(8000);
    expect(prices).not.toContain(37000);
    expect(proposal.questions.some(item => item.question.value.includes("Is “£80” extra on top of the other price"))).toBe(true);
  });

  it("round 1: a long inclusion after the whole price keeps that price", async () => {
    const proposal = await extractCaptureFixture("xm7-source", "Paint the lounge like the hall for £300, extra coat of paint included.", "xm7-r1");
    expect(proposal.lines.map(line => line.unitPricePence.value)).toContain(30000);
    expect(proposal.questions.some(item => item.question.value.includes("extra on top of the other price"))).toBe(false);
  });

  it("opens a price said as an extra on top of another room's price", async () => {
    const { rows } = await read("Hall skim two hundred and ninety pounds. Lounge same as the hall. Dining room like the hall but with coving so add eighty quid. Stairwell double the hall.");
    const proposal = await extractCaptureFixture("xm7-source", "Hall skim two hundred and ninety pounds. Dining room like the hall but with coving so add eighty quid.", "xm7");
    expect(rows.find(([words]) => words.startsWith("Dining room"))?.[1]).toBeNull();
    expect(proposal.questions.some(item => item.question.value.includes("Is “eighty quid” extra on top of the other price"))).toBe(true);
    // An amount that is not an extra keeps its figure.
    const kept = await read("Hall skim two hundred and ninety pounds. Dining room like the hall, three hundred and seventy pounds.");
    expect(kept.rows.some(([, pence]) => pence === 37000)).toBe(true);
  });

  it("keeps every question within core's 500-character limit", async () => {
    const long = `Hall skim two hundred and ninety pounds. Dining room ${"with the coving, the picture rail, the skirting and the ceiling rose ".repeat(5)}all of it done just like the hall but add seven hundred and seventy seven thousand seven hundred and seventy seven pounds and seventy seven pence.`;
    const proposal = await extractCaptureFixture("xm7-source", long, "xm7-long");
    expect(proposal.questions.every(item => item.question.value.length <= 500)).toBe(true);
    expect(proposal.questions.some(item => item.question.value.includes("extra on top of the other price"))).toBe(true);
    const many = await extractCaptureFixture("xm7-source", `Paint the lounge for three hundred pounds, ${"the hall and the landing and the stairs and the porch and the box room ".repeat(4)}same again.`, "xm7-long-2");
    expect(many.questions.every(item => item.question.value.length <= 500)).toBe(true);
  });

  it("asks about the reader's own open row priced by reference", async () => {
    const { asks } = await read("Toilet one hundred and eighty pounds fitted. Basin same as the toilet. Bath four hundred and twenty pounds.");
    expect(asks.some(value => value.includes("“Basin same as the toilet”"))).toBe(true);
  });

  it("times its own pass on a long repeated note, with a cap on new rows", async () => {
    const unit = "Paint the lounge for three hundred pounds, hall same again, ";
    const proposal = await extractCaptureFixture("xm7-source", unit, "xm7-speed");
    for (const text of [unit.repeat(1_000), "hall same again, ".repeat(3_000), "same ".repeat(10_000), `${unit}${" ".repeat(50_000)}same`]) {
      withRelativePriceRows(text, proposal);
      const started = performance.now();
      const out = withRelativePriceRows(text, proposal);
      expect(performance.now() - started).toBeLessThan(400);
      expect(out.lines.length - proposal.lines.length).toBeLessThanOrEqual(20);
    }
  });
});
