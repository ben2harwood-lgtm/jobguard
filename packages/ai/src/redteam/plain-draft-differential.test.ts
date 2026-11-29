import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { oldCapture, oldReader, oldAmounts, oldReadInPart, outcome, expectHistoricalOutcome, expectOracleRecords, fieldSplitIssues, hasDescriptionPrice, workWords, type OracleRecords } from "./plain-draft-oracle.js";
import { amounts, readInPart, parseCaptureFixture, plainNextItem, plainRecognition, total } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// Strict money/structure/citations versus bb3dd576; descriptions may change only
// under B6. Open findings are enforced failures, never literal approvals of bad output.
const records = JSON.parse(readFileSync(new URL("./plain-draft-differential.exceptions.v1.json", import.meta.url), "utf8")) as OracleRecords;

function generatedCases(): string[] {
  let seed = 0x14bb3dd5;
  const random = (limit: number) => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  const pick = <T,>(values: readonly T[]): T => values[random(values.length)]!;
  const prices = ["£200", "200 pounds", "two hundred", "a hundred and twenty", "two hundred pounds", "a hundred and twenty pounds", "£1,200.50", "twenty pounds and fifty pence"];
  const cues = ["make that", "actually", "scratch that", "call it", "sorry", "no"];
  const separators = [",", ", ", ";", "; ", ".", ". ", " and ", " then "];
  const items = ["Fit door", "paint wall", "tile floor", "Kitchen fit units", "Bedroom two paint walls", "supply and fit latch"];
  const cases = ["Fit door £100, actually £200,paint wall £300", "Fit door £100, actually two hundred,paint wall £300"];
  for (let index = 0; index < 3600; index++) {
    let text = `${pick(items)} ${pick(prices)}`;
    for (let part = 0, count = 1 + random(3); part < count; part++) {
      const cue = pick(cues);
      const filler = "the details include ".repeat(60).slice(0, pick([0, 0, 0, 1, 60, 399, 400, 401, 1200, random(1201)]));
      text += `${pick(separators)}${cue} ${filler}${pick(prices)}${cue === "call it" ? " instead" : ""}${pick(separators)}${pick(items)} ${pick(prices)}`;
    }
    if (index % 4 === 0) text += `${pick(separators)}£500 ${pick(["in total", "all in", "altogether", "for the whole job", "for the lot", "for everything"])}${pick(separators)}paint wall £300`;
    cases.push(text);
  }
  return cases;
}

describe("RT-FIX-14 seeded differential against bb3dd576", () => {
  it("checks strict fields and B6 on all 3,602 correction/item/amount/separator/filler mixes", () => {
    const cases = generatedCases();
    expect(cases).toHaveLength(3602);
    expectOracleRecords(records, cases.flatMap((_, index) => ["capture", "reader"].map(name => `case-${index}/${name}`)), 0, 1175);
    const failures = new Map<string, number>();
    for (const [index, text] of cases.entries()) {
      for (const [name, old, current] of [["capture", oldCapture, parseCaptureFixture], ["reader", oldReader, readSpokenJob]] as const) {
        const expected = outcome(() => old("s", text));
        const actual = outcome(() => current("s", text));
        for (const check of expectHistoricalOutcome(`case-${index}/${name}`, actual, expected, records)) failures.set(check, (failures.get(check) ?? 0) + 1);
      }
    }
    expect(Object.fromEntries(failures)).toEqual({ strict: 963, "b6-price": 638, "b6-work": 574 });
    console.info("RT_FIX_8_FIELD_SPLIT", JSON.stringify({ cases: 3602, outputs: 7204, strictExceptions: 0, openOutputs: 1175, failures: Object.fromEntries(failures), unexpected: 0 }));
  }, 120_000);

  it.each(["£200", "t£200 instead", "200 pounds", "20p", "twenty pounds and fifty pence", "a hundred quid", "two p", "200 each", "each door 200", "per metre twenty"])("rejects B6 description price wording: %s", price => {
    expect(hasDescriptionPrice(`fit door ${price}`)).toBe(true);
  });

  it("keeps whole work tokens while permitting description edits and questions", () => {
    expect(workWords("Fit the kitchen door for two hundred pounds each")).toEqual(["fit", "kitchen", "door"]);
    const old = { output: oldReader("s", "Fit door £200, paint wall £300") };
    const edited = structuredClone(old);
    edited.output.lines[0]!.description.value = "Carefully fit the door";
    edited.output.questions = [];
    expect(fieldSplitIssues(edited, old)).toEqual([]);
    edited.output.lines[0]!.description.value = "fit doorway";
    expect(fieldSplitIssues(edited, old).map(issue => issue.check)).toEqual(["b6-work"]);
    edited.output.lines[0]!.description.value = "fit door £200";
    expect(fieldSplitIssues(edited, old).map(issue => issue.check)).toEqual(["b6-price"]);
  });

  it("detects strict money, citations, counts, quantity, units, rooms and totals independently", () => {
    const old = { output: oldReader("s", "Kitchen fit door £200, paint wall £300") };
    const priceCitation = old.output.lines[0]!.unitPricePence.provenance;
    if (priceCitation.kind !== "extracted") throw new Error("missing money citation");
    const changes = [
      (value: typeof old.output) => { value.lines.pop(); },
      (value: typeof old.output) => { value.lines[0]!.unitPricePence.value = 1; },
      (value: typeof old.output) => { const provenance = value.lines[0]!.unitPricePence.provenance; if (provenance.kind === "extracted") provenance.span.start++; else throw new Error("missing money citation"); },
      (value: typeof old.output) => { value.lines[0]!.priceBasis = "each"; },
      (value: typeof old.output) => { value.lines[0]!.quantity.value = "6"; },
      (value: typeof old.output) => { value.lines[0]!.unit.value = "doors"; },
      (value: typeof old.output) => { value.lines[0]!.areaKey = "bedroom"; },
      (value: typeof old.output) => { value.areaPrices = [{ areaKey: "kitchen", pence: 1, provenance: priceCitation }]; },
      (value: typeof old.output) => { value.wholeJobPrice = { pence: 1, provenance: priceCitation }; },
    ];
    for (const change of changes) {
      const actual = structuredClone(old);
      change(actual.output);
      expect(fieldSplitIssues(actual, old).map(issue => issue.check)).toContain("strict");
    }
    expect(() => expectHistoricalOutcome("repaired", old, old, { strictExceptions: [], openFindings: [{ finding: "guard", check: "strict", cases: ["repaired"] }] })).toThrow();
    expect(() => fieldSplitIssues(old, old, { id: "stale", finding: "guard", replacements: [[["output", "lines", 0, "priceBasis"], old.output.lines[0]!.priceBasis]] })).toThrow();
  });

  it.each(["£200", "two hundred pounds", "two hundred"])("retains the next wall after actually %s with no comma space", amount => {
    const text = `Fit door £100, actually ${amount},paint wall £300`;
    expect(parseCaptureFixture("s", text)).toEqual(oldCapture("s", text));
    expect(readSpokenJob("s", text)).toEqual(oldReader("s", text));
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      const lines = read("s", text).lines;
      // Bare "two hundred" is not an amount in bb3dd576 either: preserve its open
      // correction, including the wall, rather than silently extending the price grammar.
      const bare = amount === "two hundred";
      expect(lines).toHaveLength(bare ? 1 : 2);
      expect(lines.map(line => line.unitPricePence.value)).toEqual(bare ? [null] : [null, 30000]);
      if (!bare) expect(lines[1]!.description.value).toBe("paint wall");
    }
  });

  it("matches separator edges through grouped, long, corrupted and spoken literals", () => {
    for (const amount of ["£1,200.50", "£200", "£200ish", "200 pounds", "two hundred pounds", "a hundred and twenty pounds",
      "seven hundred and seventy seven thousand seven hundred and seventy seven pounds and seventy seven pence",
      `two${" ".repeat(1200)}hundred pounds`, `200${" ".repeat(1200)}pounds`, "£200\u200b", "£200..50", "£1,200,300,400,500", "£200,12345678901234567890"]) {
      for (const separator of [",", ", ", ";", "; ", ".", ". ", " and ", " then "]) {
        const text = `Fit door £100, actually ${amount}${separator}paint wall £300`;
        expect(outcome(() => parseCaptureFixture("s", text)), text).toEqual(outcome(() => oldCapture("s", text)));
        expect(outcome(() => readSpokenJob("s", text)), text).toEqual(outcome(() => oldReader("s", text)));
      }
    }
  }, 60_000);

  it("keeps backward amount guards identical through unbounded whitespace and connector chains", () => {
    const gap = " ".repeat(1_200);
    const prefixes = ["", "Fit door ", "half a ", `half${gap}of${gap}a `, "a quarter of a ",
      "between £400 and ", `between £400 and${gap}`, "four to ", `four${gap}to${gap}`,
      "one million ", `one million${gap}`, "one thousand and a ", `one${" and a of-".repeat(150)}`,
      "200, ", "200-", "two hundred pounds, ", "point ", "grand-", "xpoint ", "K ", "ſix ",
      "between " + "x".repeat(60) + " and ", "between " + "x".repeat(61) + " and "];
    const suffixes = ["", " and five", "-a dozen", " fit door", " and a half", " and five pounds, paint wall £300"];
    for (const before of prefixes) for (const after of suffixes) {
      expect(readInPart(before, after), JSON.stringify({ before, after })).toBe(oldReadInPart(before, after));
      for (const price of ["£200", "two hundred pounds", "a thousand pounds", "twenty pounds and fifty pence"]) {
        const text = before + price + after;
        expect(amounts(text), text).toEqual(oldAmounts(text));
      }
    }
  }, 60_000);

  it("keeps total lookup identical to the original clause-suffix predicate at every offset", () => {
    for (const text of ["£200 in total,paint", "£200 in total.paint", "£200 in totalx,paint", "£200 install in total", "£200 all in,paint", "£200 xaltogether;paint", "£200 for everything!paint", "£200 Kaltogether;paint", "£200 ſall in,paint", "£200 all in total;paint", "£200 for every\u200bthing,paint"]) {
      const recognition = plainRecognition(text);
      for (let from = 0; from <= text.length; from++) {
        const next = recognition.next(from);
        const expected = total.test(next.split(/[,;.!?\r\n]/u)[0]!);
        expect(recognition.totalAt(from), `${text} at ${from}`).toBe(expected);
        expect(plainNextItem(next, () => false, () => false, recognition.totalAt(from))).toBe(
          /^(?:about\s+)?(?:£?\d|in total\b|altogether\b|all in\b)/iu.test(next) && expected);
      }
    }
  }, 60_000);
});
