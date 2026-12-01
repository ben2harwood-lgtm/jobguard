import { describe, expect, it } from "vitest";
import { amounts, readInPart, parseCaptureFixture, plainNextItem, plainRecognition, total } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { oldCapture, oldReader, oldAmounts, oldReadInPart, outcome, priceChanges, expectHistoricalOutcome, moneyLossIssues } from "./test/plain-draft-oracle.js";
import { checkRT17Outcome, expectRT17Outcome, finishRT17Oracle } from "./test/plain-draft-rt17-records.js";
import { afterAll } from "vitest";
afterAll(() => finishRT17Oracle("differential/"));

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
  it("rejects an otherwise identical output whose price questions were emptied (#1127 review 7307348658)", () => {
    const text = "Fit door £100, actually £200,paint wall £300";
    const original = outcome(() => oldCapture("s", text));
    const actual = { output: parseCaptureFixture("s", text) };
    expect(moneyLossIssues(actual, original, text)).toEqual([]);
    const emptied = { output: { ...actual.output, questions: [] } };
    expect(moneyLossIssues(emptied, original, text).length).toBeGreaterThan(0);
    expect(() => expectHistoricalOutcome("mutation", emptied, original, { strictExceptions: [], openFindings: [] }, [], text)).toThrow(/now silent/u);
  });
  it("rejects the desktop mutation even through the existing b6-work open record", () => {
    const text = "Kitchen fit units 200 pounds.make that two hundred pounds and tile floor £1,200.50";
    const original = outcome(() => oldCapture("s", text));
    const actual = { output: parseCaptureFixture("s", text) };
    expectRT17Outcome("differential/mix/21/capture", actual, original, text);
    const tile = actual.output.lines[1]!;
    expect(tile.description.value).toBe("tile floor");
    expect(tile.unitPricePence.value).toBe(120050);
    tile.description.value = "Kitchen fit units";
    // Re-review: changing only the value must fail even with both citation
    // endpoints and the price untouched (the b6-work finding is already open).
    expect(priceChanges(actual, original).gained).toEqual([]);
    expect(priceChanges(actual, original).newlyAttributed).toHaveLength(1);
    expect(() => expectRT17Outcome("differential/mix/21/capture", actual, original, text))
      .toThrow(/no price changes owner or source/u);
    // Even a new exact allowance cannot authorize work absent from that span.
    expect(() => expectHistoricalOutcome("mutation", actual, original, {
      strictExceptions: [], openFindings: [{ finding: "existing work mismatch", check: "b6-work", cases: ["mutation"] }],
    }, priceChanges(actual, original).newlyAttributed, text)).toThrow(/priced work matches cited span/u);
    if (tile.description.provenance.kind !== "extracted") throw new Error("Expected cited work");
    tile.description.provenance.span.start = 0;
    expect(priceChanges(actual, original).gained).toEqual([]);
    expect(priceChanges(actual, original).newlyAttributed).toHaveLength(1);
    expect(() => expectRT17Outcome("differential/mix/21/capture", actual, original, text))
      .toThrow(/no price changes owner or source/u);
    expect(() => expectHistoricalOutcome("mutation", actual, original, {
      strictExceptions: [{ id: "mutation", finding: "cannot waive money", replacements: [[["output", "lines"], actual.output.lines]] }],
      openFindings: [{ finding: "existing work mismatch", check: "b6-work", cases: ["mutation"] }],
    })).toThrow(/no price changes owner or source/u);
  });

  it("detects added, duplicated, reassigned, room and whole-job prices independently of open findings", () => {
    const original = { output: readSpokenJob("s", "Fit door £200, paint wall £300") };
    const duplicate = structuredClone(original);
    duplicate.output.lines.push(structuredClone(duplicate.output.lines[0]!));
    expect(priceChanges(duplicate, original).gained.map(fact => fact.pence)).toEqual([20000]);
    const moved = structuredClone(original);
    [moved.output.lines[0]!.unitPricePence, moved.output.lines[1]!.unitPricePence] =
      [moved.output.lines[1]!.unitPricePence, moved.output.lines[0]!.unitPricePence];
    expect(priceChanges(moved, original).gained).toEqual([]);
    expect(priceChanges(moved, original).newlyAttributed).toHaveLength(2);
    const provenance = original.output.lines[0]!.unitPricePence.provenance;
    if (provenance.kind !== "extracted") throw new Error("Expected a cited fixture price");
    const whole = structuredClone(original);
    whole.output.wholeJobPrice = { pence: 50000, provenance };
    expect(priceChanges(whole, original).gained.map(fact => fact.kind)).toEqual(["whole-job"]);
    const room = structuredClone(original);
    room.output.areaPrices.push({ areaKey: "kitchen", pence: 50000, provenance });
    expect(priceChanges(room, original).gained.map(fact => fact.kind)).toEqual(["room:kitchen"]);
    const lost = structuredClone(original);
    lost.output.lines[0]!.unitPricePence.value = null;
    expect(priceChanges(lost, original).lost.map(fact => fact.pence)).toEqual([20000]);
  });

  it("names the actually lost citation when two work items have the same price", () => {
    const original = { output: readSpokenJob("s", "Fit door £200, paint wall £200") };
    const actual = structuredClone(original);
    actual.output.lines[0]!.unitPricePence.value = null;
    const changes = priceChanges(actual, original);
    expect(changes.gained).toEqual([]);
    expect(changes.lost).toHaveLength(1);
    expect(changes.lost[0]!.span).toEqual({ sourceId: "s", sourceVersion: 1, start: 9, end: 13 });
    expect(changes.lost[0]!.workText).toBe("fit door");
    expect(changes.newlyAttributed).toEqual([]);
  });

  // Four slices of the same 3,602 mixes, so each stays inside the hang guard on slower CI runners.
  const mixes = generatedCases();
  it.each([0, 1, 2, 3])("preserves strict fields and B6 on 3,602 correction/item/amount/separator/filler mixes (slice %i of 4)", slice => {
    const size = Math.ceil(mixes.length / 4);
    for (const [offset, text] of mixes.slice(slice * size, (slice + 1) * size).entries()) {
      const index = slice * size + offset;
      for (const [name, old, current] of [["capture", oldCapture, parseCaptureFixture], ["reader", oldReader, readSpokenJob]] as const) {
        const expected = outcome(() => old("s", text));
        const actual = outcome(() => current("s", text));
        checkRT17Outcome(`differential/mix/${index}/${name}`, actual, expected, text);
      }
    }

  }, 120_000);

  it.each(["£200", "two hundred pounds", "two hundred"])("retains the next wall after actually %s with no comma space", amount => {
    const text = `Fit door £100, actually ${amount},paint wall £300`;
    checkRT17Outcome(`differential/no-space/${amount}/capture`, outcome(() => parseCaptureFixture("s", text)), outcome(() => oldCapture("s", text)), text);
    checkRT17Outcome(`differential/no-space/${amount}/reader`, outcome(() => readSpokenJob("s", text)), outcome(() => oldReader("s", text)), text);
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
        checkRT17Outcome(`differential/separator/${amount}/${JSON.stringify(separator)}/capture`, outcome(() => parseCaptureFixture("s", text)), outcome(() => oldCapture("s", text)), text);
        checkRT17Outcome(`differential/separator/${amount}/${JSON.stringify(separator)}/reader`, outcome(() => readSpokenJob("s", text)), outcome(() => oldReader("s", text)), text);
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
