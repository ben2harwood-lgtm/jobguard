import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { amounts, spokenPounds } from "../capture-fixture-parser.js";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";
import { namedPriceRecap, repeatedSummaryItems } from "../named-price-recap.js";

const id = "00000000-0000-4000-8000-000000000001";
const work = "Fit the balustrade and paint the architrave";
const expectedWork = ["Fit the balustrade", "paint the architrave"];
const listed = "There’s a loose landing floorboard, sixty pounds, and the kitchen extractor switch, fifty-five.";
const recaps = [
  ". The architrave is £65. The balustrade is £180.",
  " £65 for the architrave £180 for the balustrade",
  ". Prices are sixty five pounds for the architrave and one hundred and eighty pounds for the balustrade.",
  ". The architrave is £65. £180 for the balustrade.",
];
describe("explicit named price recaps", () => {
  it.each(recaps)("binds reversed labels, preserving the original action and both source spans: %s", async recap => {
    const text = work + recap;
    const proposal = await extractCaptureFixture(id, text, "recap");
    const { timeline: _timeline, ...job } = readSpokenJob(id, text);
    for (const lines of [proposal.lines, job.lines, checkSpokenNumbers(job, text).lines]) {
      expect(lines.map(line => line.description.value)).toEqual(expectedWork);
      expect(lines.map(line => line.unitPricePence.value)).toEqual([18000, 6500]);
      for (const line of lines) {
        const words = line.description.provenance, figure = line.unitPricePence.provenance;
        expect(words.kind).toBe("extracted");
        expect(figure.kind).toBe("extracted");
        if (words.kind !== "extracted" || figure.kind !== "extracted") throw new Error("missing citation");
        expect(text.slice(words.span.start, words.span.end)).toBe(line.description.value);
        expect(amounts(text.slice(figure.span.start, figure.span.end))[0]?.pence).toBe(line.unitPricePence.value);
      }
    }
    expect(job.wholeJobPrice).toBeNull();
    expect(job.areaPrices).toEqual([]);
  });

  it("requires three distinct matching labels, even when some figures match", async () => {
    const text = "Fit the door. Replace the door lock. Paint the window. The window is £110. The door lock is £38. The door is £110.";
    const draft = await extractCaptureFixture(id, text, "recap3");
    expect(draft.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
      ["Fit the door", 11000], ["Replace the door lock", 3800], ["Paint the window", 11000],
    ]);
  });

  it("keeps all six permutations of three price labels in the original work order", async () => {
    const work = "Fit the balustrade and paint the cornice and replace the balusters";
    const names = ["balustrade", "cornice", "balusters"];
    const pence = [16800, 7400, 9900];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      for (const separator of [". ", " "]) for (const priceFirst of [false, true]) {
        const prices = order.map(index => priceFirst ? `£${pence[index]! / 100} for the ${names[index]}` : `the ${names[index]} ${index === 2 ? "are" : "is"} £${pence[index]! / 100}`);
        const text = [work, ...prices].join(separator);
        const captured = await extractCaptureFixture(id, text, "permuted-names");
        expect(captured.lines.map(line => line.unitPricePence.value), text).toEqual(pence);
        expect(readSpokenJob(id, text).lines.map(line => line.unitPricePence.value), text).toEqual(pence);
      }
    }
  });

  it.each([
    "The architrave is about £65. The balustrade is £180.",
    "The architrave is £65 each. The balustrade is £180.",
    "The architrave is £65. The balustrade is £180 including VAT.",
    "The architrave is £65. The balustrade is £180 if the wall is straight.",
    "The architrave is £65. The balustrade is £180. All prices include VAT.",
    "Their last quote for the architrave was £65. The balustrade is £180.",
    "£65 for the architrave. £180 for the architrave.",
    "The sill is £65. The balustrade is £180.",
    "The architrave is £65. The balustrade is £180. Cancel the balustrade.",
    "The architrave is £65. The balustrade is £180. Fit a sill.",
  ])("does not grant a named price binding for incomplete, qualified or conflicting evidence: %s", suffix => {
    expect(namedPriceRecap(work + ". " + suffix, amounts)).toEqual([]);
  });
  it("never grants price bindings to repeated scope or to counted work", () => {
    expect(namedPriceRecap("Fit the door and paint the door. The door is £95. The door is £200.", amounts)).toEqual([]);
    expect(namedPriceRecap("Fit the doors and paint two gates. The doors are £95. Two gates are £200.", amounts)).toEqual([]);
  });
  it("rejects a model's swapped citations even when the amounts match", () => {
    const text = work + ". The architrave is £65. The balustrade is £65.";
    const { timeline: _timeline, ...job } = readSpokenJob(id, text);
    const [first, second] = job.lines;
    [first!.unitPricePence, second!.unitPricePence] = [second!.unitPricePence, first!.unitPricePence];
    expect(checkSpokenNumbers(job, text).lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
  });
  it("rejects a changed action and an extra whole-job offer", () => {
    const text = work + recaps[0];
    const { timeline: _timeline, ...job } = readSpokenJob(id, text);
    const first = job.lines[0]!;
    first.description.value = "Paint the balustrade";
    const provenance = first.unitPricePence.provenance;
    if (provenance.kind !== "extracted") throw new Error("missing price");
    job.wholeJobPrice = { pence: 18000, provenance };
    const checked = checkSpokenNumbers(job, text);
    expect(checked.lines[0]!.unitPricePence.value).toBeNull();
    expect(checked.wholeJobPrice).toBeNull();
  });
});

describe("spoken summaries of two named items", () => {
  it.each(["extractor switch fifty-five; landing floorboard sixty", "landing floorboard sixty; extractor switch fifty five pounds"])("keeps both original items and asks about each: %s", async recap => {
    const text = `${listed} Summary: ${recap}.`;
    const proposal = await extractCaptureFixture(id, text, "noun-summary");
    const { timeline: _timeline, ...job } = readSpokenJob(id, text);
    for (const result of [proposal, job, checkSpokenNumbers(job, text)]) {
      expect(result.lines).toHaveLength(2);
      const questions = result.questions.map(q => "text" in q ? q.text : q.question.value);
      for (const [i, [name, price]] of ([["loose landing floorboard", "sixty pounds"], ["kitchen extractor switch", "fifty-five"]] as const).entries()) {
        const row = result.lines[i]!;
        expect(row.description.value).toContain(name);
        expect(row.unitPricePence.value).toBeNull();
        const citation = row.description.provenance;
        if (citation.kind !== "extracted") throw new Error("missing original item citation");
        expect(text.slice(citation.span.start, citation.span.end)).toBe(row.description.value);
        expect(citation.span.start).toBeLessThan(text.indexOf("Summary"));
        expect(questions.some(q => q.includes(name) && q.includes(price))).toBe(true);
      }
      expect(result.wholeJobPrice?.pence).toBeUndefined();
      if ("areaPrices" in result) expect(result.areaPrices).toEqual([]);
    }
  });
  it.each([
    `${listed} Summary: extractor switch forty-five; landing floorboard sixty.`,
    `${listed} Summary: extractor switch fifty-five; extractor switch fifty-five.`,
    `${listed} Summary: extractor switch fifty-five; landing floorboard sixty including VAT.`,
    `${listed} Summary: extractor switch fifty-five; landing floorboard sixty. Fit new sockets.`,
    `There is a front switch, sixty pounds, and the kitchen switch, fifty-five. Summary: switch sixty; kitchen switch fifty-five.`,
    listed.replace("sixty pounds", "sixty") + " Summary: landing floorboard sixty; extractor switch fifty-five.",
  ])("keeps conflicting or incomplete summaries on the ordinary review path: %s", text => {
    expect(repeatedSummaryItems(text, spokenPounds)).toEqual([]);
  });
});

describe("standalone named component prices", () => {
  const lists = [
    ["The prices are £90 for the gate latch and £210 for the garden gate hinges.", ["gate latch", "garden gate hinges"], [9000, 21000]],
    ["There is £130 for the garden tap and £130 for the shed door lock.", ["garden tap", "shed door lock"], [13000, 13000]],
    ["First the front door lock, £180. Second the kitchen cupboard handles, £95.", ["front door lock", "kitchen cupboard handles"], [18000, 9500]],
    ["For the estimate, window restrictors are £110 and the replacement kitchen sink is £240.", ["window restrictors", "replacement kitchen sink"], [11000, 24000]],
    ["The prices are eighty five pounds for the wall mirror and one hundred and twenty pounds for the shower screen.", ["wall mirror", "shower screen"], [8500, 12000]],
    ["First a boiler valve, £19.50. Second the shower screen, £95. Third the sink trap, £12.", ["boiler valve", "shower screen", "sink trap"], [1950, 9500, 1200]],
  ] as const;
  it.each(lists)("keeps the component words, amount and citations for each item: %s", async (text, names, pence) => {
    const proposal = await extractCaptureFixture(id, text, "component-list");
    const { timeline: _timeline, ...job } = readSpokenJob(id, text);
    for (const lines of [proposal.lines, job.lines, checkSpokenNumbers(job, text).lines]) {
      expect(lines.map(line => line.description.value)).toEqual(names);
      expect(lines.map(line => line.unitPricePence.value)).toEqual(pence);
      for (const line of lines) {
        const desc = line.description.provenance, price = line.unitPricePence.provenance;
        if (desc.kind !== "extracted" || price.kind !== "extracted") throw new Error("missing component or price citation");
        expect(text.slice(desc.span.start, desc.span.end)).toEqual(line.description.value);
        expect(amounts(text.slice(price.span.start, price.span.end))[0]?.pence).toBe(line.unitPricePence.value);
      }
    }
    expect(job.areaPrices).toEqual([]);
    expect(job.wholeJobPrice).toBeNull();
  });
  it.each([
    "The prices are £90 for the gate latch and £210 for the gate latches.",
    "The prices are £90 for the gate latch or £210 for the garden gate hinges.",
    "The prices are £90 for the gate latch and £210 for the garden gate hinges if needed.",
    "The prices are £90 for the gate latch and about £210 for the garden gate hinges.",
    "The prices are £90 for the gate latch and £210 for the garden gate hinges including VAT.",
    "The prices are £90 for the gate latch and £210 for the garden gate hinges. Both including VAT.",
    "The prices are £90 for the gate latch and £210 for the garden gate hinges each.",
    "The prices are £90 for the gate latch and £210 for the plumber's invoice.",
    "There is £130 for the garden tap and £130 for the kitchen.",
    "There is £130 for the garden tap and £130 for the shed door lock allowance.",
    "There is £130 for the garden tap and £130 for the two shed door locks.",
    "First the front door lock, £180. First the kitchen handles, £95.",
    "First the front door lock, £180. Third the kitchen handles, £95.",
    "First replacement lock, £180. Third kitchen handles, £95.",
    "First the front door lock, £180. Second the alternative lock, £95.",
    "For the estimate, the garden tap was £95 and the sink is £240.",
    "For the estimate, the garden tap is £95 and the sink is £240. The sink is cancelled.",
  ])("requires a complete unqualified list: %s", async text => {
    expect(namedPriceRecap(text, amounts)).toEqual([]);
    const capture = await extractCaptureFixture(id, text, "uncertain-component-list");
    const job = readSpokenJob(id, text);
    for (const result of [capture, job]) expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });
});

it.each(["as required", "where necessary", "subject to approval", "if needed", "as an estimate", "as quoted", "as last invoiced", "depending on approval", "assuming consent", "at cost", "cost only", "to be confirmed", "hourly", "per hour", "provisional"])("keeps qualified work open when its words recur beside a price: %s", async qualifier => {
  const work = `Fit the bath ${qualifier} and replace the towel rail`;
  const pairs = [[`The bath ${qualifier} is £95`, "The towel rail is £180"], [`£95 for the bath ${qualifier}`, "£180 for the towel rail"]];
  for (const pair of pairs) for (const words of [pair, [...pair].reverse()]) for (const separator of [". ", " "]) {
    const text = [work, ...words].join(separator) + ".";
    expect(namedPriceRecap(text, amounts)).toEqual([]);
    const capture = await extractCaptureFixture(id, text, "qualified-recap");
    const { timeline: _timeline, ...job } = readSpokenJob(id, text);
    for (const lines of [capture.lines, job.lines, checkSpokenNumbers(job, text).lines]) {
      expect(lines.map(line => line.unitPricePence.value)).not.toContain(9500);
    }
  }
});
