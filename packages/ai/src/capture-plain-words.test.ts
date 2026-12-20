import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCaptureFixture, CaptureFixtureError, spokenPounds } from "./capture-fixture-parser.js";

const walk = "Bathroom refit for Mrs Sample at 4 Madeup Lane. Rip out the old suite and take it away, fit a new bath, basin and toilet, tile the walls and floor, new extractor fan. About 4800 pounds all in, should take two weeks.";
function citations(text: string) {
  const proposal = parseCaptureFixture("source", text);
  for (const field of [proposal.title, ...proposal.lines.flatMap(line => [line.description, line.unitPricePence])]) {
    if (field.provenance.kind === "extracted") {
      const { start, end } = field.provenance.span;
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeLessThanOrEqual(text.length);
      if (typeof field.value === "string") expect(text.slice(start, end)).toBe(field.value);
    }
  }
  return proposal;
}
describe("plain words draft helper", () => {
  it("splits the exact real-builder walk with source offsets, unknown rates and separate total/timing questions", () => {
    const result = citations(walk);
    expect(result.title.value).toBe("Bathroom refit");
    expect(result.lines.map(line => line.description.value)).toEqual([
      "Rip out the old suite and take it away", "fit a new bath, basin and toilet", "tile the walls and floor", "new extractor fan",
    ]);
    expect(result.lines.map(line => line.unitPricePence.value)).toEqual([null, null, null, null]);
    expect(result.questions.map(q => q.question.value)).toEqual([
      "Confirm disposal and waste allowance",
      "You said “About 4800 pounds all in”. Add a price to each line, or put it on one line.",
      "Confirm timing: should take two weeks",
    ]);
    expect(Object.keys(result).sort()).toEqual(["lines", "materials", "questions", "title"]);
  });
  it("matches the entire golden fixture record with the approved parser source hash", async () => {
    const { runCaptureEvaluation } = await import("./evaluation-runner.js");
    const { createGoldenRunRecord } = await import("./golden-run-record.js");
    const actual = await createGoldenRunRecord(await runCaptureEvaluation());
    const recorded = JSON.parse(readFileSync(new URL("../../../docs/fixtures/ai/golden-run.v1.json", import.meta.url), "utf8")) as typeof actual;
    expect(actual).toEqual(recorded);
  });
  it("turns the screen's ordinary-word example into the same six cited work lines", () => {
    const screen = readFileSync(new URL("../../../apps/web/app/ui/jobguard-app.tsx", import.meta.url), "utf8");
    const sample = /const referenceWalk=`([^`]+)`/u.exec(screen)![1]!;
    expect(sample).not.toMatch(/JOB:|ITEM:/u);
    const result = citations(sample);
    expect(result.lines.map(line => line.description.value)).toEqual(["Protect room", "Prepare walls", "Paint walls", "Finish trim", "Clean site", "Replace shelves"]);
    expect(result.lines.map(line => line.unitPricePence.value)).toEqual([20000, 20000, 20000, 20000, 10000, null]);
  });
  it("parses only exact same-chunk prices, including decimals and thousands separators", () => {
    const text = "Bathroom refit. Remove suite £450, fit bath £1,200.50 and tile walls 450 pounds then paint ceiling 450 quid.";
    const result = citations(text);
    expect(result.lines.map(line => line.description.value)).toEqual(["Remove suite", "fit bath", "tile walls", "paint ceiling"]);
    expect(result.lines.map(line => line.unitPricePence.value)).toEqual([45000, 120050, 45000, 45000]);
    expect(result.lines.map(line => {
      const provenance = line.unitPricePence.provenance;
      return provenance.kind === "extracted" ? text.slice(provenance.span.start, provenance.span.end) : null;
    })).toEqual(["£450", "£1,200.50", "450 pounds", "450 quid"]);
  });
  it.each(["about £450", "around 450 quid", "£450 or £500", "£1.234", "£1,20", "£10000000001", "£-450"])("leaves uncertain or invalid rates unknown: %s", price => {
    expect(citations(`Bathroom. Fit bath ${price}; paint walls`).lines[0]?.unitPricePence.value).toBeNull();
  });
  it("keeps material lists together, supports sentence ends and line breaks, and caps titles", () => {
    const result = citations("Bathroom at fictional site! Fit bath, basin and toilet? Paint walls; seal floor\nclean site");
    expect(result.title.value).toBe("Bathroom");
    expect(result.lines.map(line => line.description.value)).toEqual(["Fit bath, basin and toilet", "Paint walls", "seal floor", "clean site"]);
    expect(citations(`Project name: ${"x".repeat(201)}. Fit bath; paint walls`).title.value).toHaveLength(200);
  });
  it("keeps the old single line and question if fewer than two work lines are found", () => {
    const text = "Bathroom. Fit bath £450. Should take two weeks";
    const result = citations(text);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]?.description.value).toBe(text);
    expect(result.lines[0]?.unitPricePence.value).toBeNull();
    expect(result.questions.map(q => q.question.value)).toEqual(["Check this line. Use Split to make separate work items, then edit and accept each one.",
      "You said “£450” (source characters 20-23). Which work is this price for? Confirm it before quoting."]);
  });
  it("never routes any ITEM: record through the plain splitter (generated prefixes and suffixes)", () => {
    const structured = "JOB: Fixed title\nITEM: Fit bath | £450.00\nITEM: Paint walls | £200.00";
    const expected = parseCaptureFixture("source", structured);
    for (const prefix of ["", walk, ",".repeat(1000), "<script>throw Error()</script>", Array(101).fill("Fit bath").join("; ")]) {
      for (const suffix of ["", walk, "\nFit boiler £700. Remove door"]) {
        const text = `${prefix}\n${structured}\n${suffix}`;
        const actual = parseCaptureFixture("source", text);
        // Compare every field and provenance byte, allowing only the source shift.
        const shifted = JSON.parse(JSON.stringify(actual), (_key, value: unknown) => {
          if (value && typeof value === "object" && "sourceId" in value && "start" in value && "end" in value) {
            const span = value as { sourceId: string; start: number; end: number };
            return { ...span, start: span.start - prefix.length - 1, end: span.end - prefix.length - 1 };
          }
          return value;
        });
        const extra = [...text.matchAll(/4800 pounds|£700/gu)].map(match => ({ question: {
          value: `You said “${match[0]}” (source characters ${match.index + 1}-${match.index + match[0].length}). Which work is this price for? Confirm it before quoting.`,
          provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" },
        } }));
        expect(shifted).toEqual({ ...expected, questions: [...expected.questions, ...extra] });
      }
    }
  });
  it.each([",".repeat(50_000), "https://example.invalid/path", "<h1>Fit bath</h1>", "<script>throw new Error('bad')</script>"])("keeps hostile input inert", text => {
    expect(() => citations(text)).not.toThrow();
  });
  it("retains the source and description limits and caps the number of work lines", () => {
    expect(citations(`Bathroom. Fit ${"a".repeat(600)}; paint walls`).lines[0]?.description.value).toHaveLength(500);
    expect(citations(Array(100).fill("Fit bath").join("; ")).lines).toHaveLength(100);
    expect(() => parseCaptureFixture("source", Array(101).fill("Fit bath").join("; "))).toThrowError(new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED"));
    expect(() => parseCaptureFixture("source", "a".repeat(50_001))).toThrowError(new CaptureFixtureError("INVALID_FIXTURE_SOURCE"));
  });
});

it.each(["900 quid", "900 pounds", "£900"])("walk 2 decorating separates work, parties and overall details: %s", amount => {
  const text = `Paint the hall, stairs and landing for Mr Example at 9 Notreal Road, two coats, woodwork in gloss, should be about ${amount}, four days.`;
  const result = citations(text);
  expect(result.title.value).toBe("Paint the hall, stairs and landing");
  expect(result.lines.map(line => line.description.value)).toEqual(["Paint the hall, stairs and landing, two coats", "woodwork in gloss"]);
  expect(result.lines[0]?.description.provenance.kind).toBe("inferred");
  expect(result.lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
  expect(result.questions.map(q => q.question.value).join("\n")).toContain(amount);
  expect(result.questions.map(q => q.question.value).join("\n")).toContain("four days");
});

it("keeps combined Unicode descriptions inferred and untouched descriptions exactly cited", () => {
  const text = "Paint café 🧱 for Mr Éxample at 9 Notreal Road, two coats and woodwork in gloss, should be about £1,200.50, four days.";
  const result = citations(text);
  expect(result.lines.map(line => line.description.value)).toEqual(["Paint café 🧱, two coats", "woodwork in gloss"]);
  expect(result.lines[0]?.description.provenance.kind).toBe("inferred");
  expect(result.lines[1]?.description.provenance.kind).toBe("extracted");
  expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
});
it.each(["should be about £900 or £1000", "around 900 pounds", "about £1,200.50", "approximately £900"])("overall price stays a question: %s", price => {
  const result = citations(`Paint walls, woodwork in gloss, ${price}, four days.`);
  expect(result.lines.map(line => line.description.value)).toEqual(["Paint walls", "woodwork in gloss"]);
  expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  expect(result.questions.some(q => q.question.value.includes(price))).toBe(true);
});

it("keeps exact per-item money cited after removing an intervening party clause", () => {
  const text = "Paint walls for Mr Example at 9 Notreal Road, two coats £900.25; woodwork in gloss £200";
  const result = citations(text);
  expect(result.lines.map(line => line.description.value)).toEqual(["Paint walls, two coats", "woodwork in gloss"]);
  expect(result.lines.map(line => line.unitPricePence.value)).toEqual([90025, 20000]);
  for (const line of result.lines) {
    const provenance = line.unitPricePence.provenance;
    expect(provenance.kind).toBe("extracted");
    if (provenance.kind === "extracted") expect(text.slice(provenance.span.start, provenance.span.end)).toBe(line === result.lines[0] ? "£900.25" : "£200");
  }
});
it("keeps an all-in amount attached to work unallocated and questioned", () => {
  const result = citations("Fit bath £900 all in; paint walls");
  expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  expect(result.questions.some(q => q.question.value.includes("£900 all in"))).toBe(true);
});

// Spoken quote intake (26 Nov 2026): continuous speech with no punctuation, the way Tommy dictates a job.
describe("continuous spoken quotes", () => {
  const rows = (text: string) => citations(text).lines.map(line => [line.description.value, line.quantity.value, line.unit.value, line.unitPricePence.value]);
  const cited = (text: string, line: { unitPricePence: { provenance: { kind: string; span?: { start: number; end: number } } } }) => {
    const provenance = line.unitPricePence.provenance;
    return provenance.kind === "extracted" && provenance.span ? text.slice(provenance.span.start, provenance.span.end) : null;
  };
  it("splits four spoken items in order, keeps six base units and leaves every price blank", () => {
    const text = "strip out the old kitchen fit six base units hang the new doors paint the walls";
    expect(rows(text)).toEqual([["strip out the old kitchen", "1", "item", null], ["fit six base units", "6", "base units", null],
      ["hang the new doors", "1", "item", null], ["paint the walls", "1", "item", null]]);
    const unit = citations(text).lines[1]!.unit.provenance;
    expect(unit.kind === "extracted" ? text.slice(unit.span.start, unit.span.end) : null).toBe("base units");
  });
  it("puts spoken amounts on their own rows and keeps the last price open", () => {
    const text = "strip out the old kitchen for two hundred pounds fit the new units for six hundred pounds paint the walls";
    const result = citations(text);
    expect(rows(text)).toEqual([["strip out the old kitchen", "1", "item", 20000], ["fit the new units", "1", "item", 60000],
      ["paint the walls", "1", "item", null]]);
    expect(result.lines.map(line => cited(text, line))).toEqual(["two hundred pounds", "six hundred pounds", null]);
    expect(result.lines.reduce((sum, line) => sum + (line.unitPricePence.value ?? 0), 0)).toBe(80000);
  });
  it.each(["paint the walls two hundred pounds and fit the door sixty pounds", "paint the walls £200 and fit the door £60"])(
    "reads spoken and written amounts alike: %s", text => {
      expect(rows(text)).toEqual([["paint the walls", "1", "item", 20000], ["fit the door", "1", "item", 6000]]);
    });
  it("keeps supply and fit one door as one £300 line", () => {
    const text = "supply and fit one door for three hundred pounds";
    expect(rows(text)).toEqual([["supply and fit one door", "1", "door", 30000]]);
    expect(cited(text, citations(text).lines[0]!)).toBe("three hundred pounds");
  });
  it("keeps a whole-job figure for review, never as a line price or split across rows", () => {
    const text = "strip out the old kitchen fit the new units paint the walls eight hundred pounds for the whole job";
    const result = citations(text);
    expect(rows(text)).toEqual([["strip out the old kitchen", "1", "item", null], ["fit the new units", "1", "item", null],
      ["paint the walls", "1", "item", null]]);
    expect(result.questions.map(q => q.question.value)).toContain("You said “eight hundred pounds for the whole job”. Add a price to each line, or put it on one line.");
  });
  // SQ-ST-09 (coordinator ruling, 7 Dec): a count with no each, per or lot word is never read either way; it asks.
  it("opens a price for several items and asks whether it is each or for all", () => {
    const text = "strip out the old kitchen fit six base units for six hundred pounds";
    const result = citations(text);
    expect(rows(text)).toEqual([["strip out the old kitchen", "1", "item", null], ["fit six base units", "1", "item", null]]);
    expect(result.questions.map(q => q.question.value)).toContain("Check “fit six base units for six hundred pounds”: is six hundred pounds each or for all six? Confirm before quoting.");
    expect(result.questions.map(q => q.question.value).filter(q => /Which work is this price for/u.test(q))).toEqual([]);
    const pair = "strip out the old kitchen fit two base units for six hundred pounds the pair";
    expect(rows(pair)[1]![3]).toBe(60000);
  });
  // Independent check, 26 Nov: these two read as £50 and £20 before, with no question.
  it("reads a price each as the unit price for the spoken count", () => {
    const text = "fit six doors at fifty pounds each";
    const result = citations(text);
    expect(rows(text)).toEqual([["fit six doors", "6", "doors", 5000]]);
    expect(cited(text, result.lines[0]!)).toBe("fifty pounds");
    const line = result.lines[0]!;
    expect(Number(line.quantity.value) * line.unitPricePence.value!).toBe(30000);
  });
  it("keeps spoken pence with the pounds in one amount", () => {
    const text = "supply and fit one door at twenty pounds and fifty pence";
    expect(rows(text)).toEqual([["supply and fit one door", "1", "door", 2050]]);
    expect(cited(text, citations(text).lines[0]!)).toBe("twenty pounds and fifty pence");
  });
  it.each(["supply and fit one door at £20 and 50p", "supply and fit one door at twenty pounds 50", "fit the door at twenty pounds and fifty five hundred pence"])(
    "leaves a partly read amount open with a price question: %s", text => {
      const result = citations(text);
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(result.questions.map(q => q.question.value)).toContain(`Confirm price: ${text}`);
    });
  it("leaves a per-item price open when the count or the price position is not clear", () => {
    const noCount = citations("strip out the old kitchen hang the doors at fifty pounds each");
    expect(noCount.lines[1]!.quantity.value).toBeNull();
    expect(noCount.lines[1]!.unitPricePence.value).toBe(5000);
    expect(noCount.questions.map(q => q.question.value)).toContain("Confirm how many: “hang the doors” is priced at fifty pounds each.");
    const middle = citations("strip out the old kitchen fit six doors at fifty pounds each side");
    expect(middle.lines[1]!.unitPricePence.value).toBeNull();
    expect(middle.questions.some(q => q.question.value.startsWith("Confirm price: fit six doors"))).toBe(true);
  });
  it("does not split where the verb belongs to the clause, and refuses malformed spoken amounts", () => {
    expect(rows("paint the walls and then paint the ceiling")).toEqual([["paint the walls", "1", "item", null], ["paint the ceiling", "1", "item", null]]);
    expect(rows("clear the loft ready to fit the boards paint the walls").map(row => row[0])).toEqual(["clear the loft ready to fit the boards", "paint the walls"]);
    expect(rows("strip out the old kitchen two two pounds paint the walls").map(row => row[3])).toEqual([null, null]);
  });
  // Codex review on #1001: each of these read a wrong figure with no question.
  it.each(["paint the walls for one point five pounds fit the door", "paint the walls for one million two hundred pounds fit the door"])(
    "leaves an amount open when only its end was read: %s", text => {
      const result = citations(text);
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
      expect(result.questions.some(q => q.question.value.startsWith("Confirm price: paint the walls"))).toBe(true);
    });
  it("keeps a material after old or new with its verb", () => {
    expect(rows("remove old paint £200 fit the door")).toEqual([["remove old paint", "1", "item", 20000], ["fit the door", "1", "item", null]]);
  });
  it.each(["fit twenty one doors paint the walls", "fit one hundred doors paint the walls"])("does not read part of a count: %s", text => {
    expect(rows(text)[0]!.slice(1, 3)).toEqual(["1", "item"]);
  });
  it("reads per only for the counted thing", () => {
    expect(rows("fit six doors at fifty pounds per door")).toEqual([["fit six doors", "6", "doors", 5000]]);
    for (const text of ["fit six doors at fifty pounds per pair", "fit six doors at fifty pounds per day"]) {
      const result = citations(text);
      expect(result.lines[0]!.unitPricePence.value).toBeNull();
      expect(result.questions.map(q => q.question.value)).toContain(`Confirm price: ${text}`);
    }
  });
  it("reads a door like per door, and leaves a day open", () => {
    expect(rows("fit six doors at fifty pounds a door")).toEqual([["fit six doors", "6", "doors", 5000]]);
    const text = "fit six doors at fifty pounds a day", result = citations(text);
    expect(result.lines[0]!.unitPricePence.value).toBeNull();
    expect(result.questions.map(q => q.question.value)).toContain(`Confirm price: ${text}`);
  });
  // Codex review on #1032 (planner spec, 28 Nov): a fraction, multiplier or range before an amount leaves it open; the figure is never worked out.
  it.each(["paint the walls for half a thousand pounds fit the door", "paint the walls for a quarter of a thousand pounds fit the door",
    "paint the walls for between four hundred and five hundred pounds fit the door", "paint the walls for four hundred to five hundred pounds fit the door",
    "paint the walls for 400 or 500 pounds fit the door", "paint the walls for £400 to £500 fit the door"])(
    "leaves a fraction or range open with a price question: %s", text => {
      const result = citations(text);
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
      expect(result.questions.some(q => q.question.value.startsWith("Confirm price: paint the walls"))).toBe(true);
    });
  it("reads only an amount as the other end of a range", () => {
    // RT-FIX-21 item 8 (desktop review 7262985393 item 7): the priced words come out of the description, so a rate edit
    // never shows two prices; the words after it are asked about.
    expect(rows("paint the walls for £500 to a high standard")).toEqual([["paint the walls", "1", "item", 50000]]);
    expect(citations("paint the walls for £500 to a high standard").questions.map(q => q.question.value)).toContain("Confirm price: paint the walls for £500 to a high standard; confirm what the stated amount includes.");
    for (const text of ["paint the walls for fifty pounds or sixty", "paint the walls for £400 to a thousand pounds"]) {
      expect(citations(text).lines[0]!.unitPricePence.value).toBeNull();
    }
  });
  it.each(["fit six doors at fifty pounds a door plus VAT", "fit six doors at fifty pounds each plus VAT"])(
    "reads a per-item price with VAT words after it, keeps the number and asks about VAT: %s", text => {
      const result = citations(text);
      expect(rows(text)).toEqual([["fit six doors", "6", "doors", 5000]]);
      expect(cited(text, result.lines[0]!)).toBe("fifty pounds");
      expect(result.questions.map(q => q.question.value)).toContain(`Confirm VAT: you said “${text}”. The price is kept as said; VAT is not added or taken off.`);
    });
  it("RT-FIX-21 P1-2: a per-item price said inc VAT stays open, never a net rate", () => {
    const text = "fit six doors at fifty pounds per door inc VAT";
    expect(rows(text)).toEqual([["fit six doors", "6", "doors", null]]);
    expect(citations(text).questions.map(q => q.question.value)).toContain("You said “fifty pounds per door” including VAT. Confirm the price before VAT.");
  });
  it.each(["fit six doors at fifty pounds a day plus VAT", "fit six doors at fifty pounds a day including materials", "fit six doors at fifty pounds a visit for the hall"])(
    "leaves a per-item price open when its word is not the counted thing, whatever follows: %s", text => {
      const result = citations(text);
      expect(result.lines[0]!.unitPricePence.value).toBeNull();
      expect(result.questions.map(q => q.question.value)).toContain(`Confirm price: ${text}`);
    });
  // Rate qualifier guard (planner rule 2): "a <counted thing>" is per item even when more words follow; those words are asked about.
  it.each(["fit six doors at fifty pounds a door including hinges", "fit six doors at fifty pounds a door for the hall"])(
    "keeps a per-item price when more words follow the counted thing, and asks about them: %s", text => {
      const result = citations(text);
      expect(rows(text)).toEqual([["fit six doors", "6", "doors", 5000]]);
      expect(result.questions.map(q => q.question.value)).toContain(`Check “${text}”: the words after the price were not read into this line.`);
    });
  // Unread number guard (planner rule 1) and rule 2 together: either the exactly said figure on the right basis, or open with a
  // question; never a different figure.
  it("never proposes a different figure for amounts with unread numbers or rate words around them", () => {
    const amounts: [string, number][] = [["fifty pounds", 5000], ["a hundred pounds", 10000], ["two hundred pounds", 20000], ["£300", 30000]];
    const prefixes = ["", "one thousand and ", "half ", "two or three ", "about ", "a quarter of ", "one million ", "a dozen ", "a score and ", "3k and "];
    const suffixes = ["", " a door including hinges", " a day including materials", " each plus VAT", " and five", " and a grand", " and 2k"];
    for (const [said, pence] of amounts) for (const prefix of prefixes) for (const suffix of suffixes) {
      const text = `fit six doors at ${prefix}${said}${suffix}`;
      const result = citations(text);
      const line = result.lines[0]!;
      const asked = result.questions.some(q => /^(?:Confirm price|Check)/u.test(q.question.value));
      if (line.unitPricePence.value === null) { expect(asked, text).toBe(true); continue; }
      // "one thousand and fifty pounds" is one whole amount, read exactly; any other prefix leaves it open.
      const whole = prefix === "" ? pence : prefix === "one thousand and " && !/^(?:a |£)/u.test(said) ? 100000 + pence : null;
      expect(line.unitPricePence.value, text).toBe(whole);
      // No rate word: a line price for six doors, asked about (the existing rule).
      if (!suffix) { expect(asked, text).toBe(true); continue; }
      expect(suffix.startsWith(" a door") || suffix.startsWith(" each"), text).toBe(true);
      expect([line.quantity.value, line.unit.value], text).toEqual(["6", "doors"]);
    }
  });
  it("leaves a partly read spoken amount open: fit one door for one thousand and a hundred pounds", () => {
    const text = "fit one door for one thousand and a hundred pounds";
    const result = citations(text);
    expect(result.lines[0]!.unitPricePence.value).toBeNull();
    expect(result.questions.map(q => q.question.value)).toContain(`Confirm price: ${text}`);
  });
  it("SQ-18: leaves nested scale words open and asks: fit the worktop for two thousand and forty five hundred pounds", () => {
    const text = "fit the worktop for two thousand and forty five hundred pounds";
    const result = citations(text);
    expect(result.lines.map(line => line.unitPricePence.value)).not.toContain(650000);
    expect(result.lines[0]!.unitPricePence.value).toBeNull();
    expect(result.questions.map(q => q.question.value)).toContain(`Confirm price: ${text}`);
  });
  it("keeps a line price said with VAT words unchanged and asks about VAT", () => {
    const text = "supply and fit one door for two hundred pounds plus VAT";
    const result = citations(text);
    expect(result.lines[0]!.unitPricePence.value).toBe(20000);
    expect(result.questions.map(q => q.question.value)).toContain(`Confirm VAT: you said “${text}”. The price is kept as said; VAT is not added or taken off.`);
  });
  it("keeps a leading decorate, render or rehang clause as a line", () => {
    expect(rows("decorate the bedroom for two hundred pounds fit the door for fifty pounds paint the ceiling for sixty pounds")).toEqual([
      ["decorate the bedroom", "1", "item", 20000], ["fit the door", "1", "item", 5000], ["paint the ceiling", "1", "item", 6000]]);
  });
});
it.each([["two hundred pounds", 200], ["sixty quid", 60], ["a thousand pounds", 1000], ["one thousand two hundred and fifty pounds", 1250],
  ["twenty five pounds", 25], ["two two pounds", null], ["hundred pounds", null], ["fifteen hundred pounds", 1500], ["two hundred three hundred pounds", null],
  // SQ-18: scale words never nest; after "thousand" only 1-999 follows.
  ["two thousand and forty five hundred pounds", null], ["one thousand twelve hundred pounds", null], ["two thousand and nine hundred pounds", 2900],
  ["forty five hundred pounds", 4500]])("reads spoken pounds: %s", (words, value) => {
  expect(spokenPounds(words)).toBe(value);
});

describe("RT-FIX-17: a structured JOB: header amount", () => {
  const rows = "\nITEM: Protect room | £600.00\nITEM: Paint walls | £600.00";
  it("equal to the sum of the priced ITEM rows is the stated total: no question", () => {
    const questions = parseCaptureFixture("source", `JOB: Fictional check £1,200 job${rows}`).questions.map(q => q.question.value);
    expect(questions).toEqual(["Confirm disposal and waste allowance"]);
  });
  it.each([["£1,500", "£1,500"], ["£600 or £1,200", "£600"]])("that does not match the rows is still asked about: %s", (said, asked) => {
    const questions = parseCaptureFixture("source", `JOB: Fictional check ${said} job${rows}`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes(`“${asked}”`) && /Which work is this price for/u.test(q))).toBe(true);
  });
  it.each([
    "deposit £1,200", "£1,200 plus materials", "about £1,200", "£1,200 plus VAT", "£1,200 including VAT", "£1,200 excluding VAT",
    "£1,200 scratch that", "£1,200 then make that 1,500", "£1,200 or 1500", "£1,200 a day", "£1,200 each",
  ])("qualified, corrected or alternative is still asked about: %s", said => {
    const questions = parseCaptureFixture("source", `JOB: Fictional check ${said}${rows}`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("“£1,200”") && /Which work is this price for/u.test(q))).toBe(true);
  });
  it.each(["Fit door £100", "Fictional check £100"])("without a total cue, or naming work, is still asked about even when the rows match: %s", said => {
    const questions = parseCaptureFixture("source", `JOB: ${said}\nITEM: Paint walls | £100.00`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("“£100”") && /Which work is this price for/u.test(q))).toBe(true);
  });
  it("asks about each unplaced occurrence of a repeated amount, not just the first", async () => {
    const { unplacedAmountQuestions } = await import("./capture-fixture-parser.js");
    const text = "fit a door £100 and paint the hall £100";
    const asked = unplacedAmountQuestions(text, [], ["You said “fit a door £100”. Which work is this?"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("source characters 36-39");
    expect(unplacedAmountQuestions(text, [], [])).toHaveLength(2);
    const many = unplacedAmountQuestions("paint £5. ".repeat(7), [], []);
    expect(many).toHaveLength(1);
    expect(many[0]).toContain("“£5” 7 times (source characters 7-8, 17-18,");
  });
  it.each([
    "£1,200 provisional total", "estimate for kitchen £1,200 job", "£1,200 minus two hundred", "£1,200, strike that",
    "£1,200 inc. tax", "£1,200 for labour", "£1,200",
  ])("not a plain total (estimate, deduction, withdrawal, labour, tax, no cue) is still asked about: %s", said => {
    const questions = parseCaptureFixture("source", `JOB: Fictional check ${said}${rows}`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("“£1,200”") && /Which work is this price for/u.test(q))).toBe(true);
  });
  it.each([["£0.29 job", "0.29", "£1.00", false], ["£9999980000.02 job", "0.999999", "£9999990000.01", true]])("uses exact decimal arithmetic: %s", (said, quantity, price, asked) => {
    const questions = parseCaptureFixture("source", `JOB: Fictional check ${said}\nITEM: Paint walls | QTY: ${quantity} | ${price}`).questions.map(q => q.question.value);
    expect(questions.some(q => /Which work is this price for/u.test(q))).toBe(asked);
  });
  it.each([
    ["Total £100 inc. tax", "£100", "\nITEM: Paint walls | £100.00"], ["Total £100 labour-only", "£100", "\nITEM: Paint walls | £100.00"],
    ["Total £100, strike that", "£100", "\nITEM: Paint walls | £100.00"], ["Total £1,200 provisional", "£1,200", rows],
    ["Total £1,200 downpayment", "£1,200", rows], ["Total fit door £1,200", "£1,200", rows],
  ])("a total cue does not hide a qualifier, withdrawal or work (review 7306895569): %s", (said, amount, items) => {
    const questions = parseCaptureFixture("source", `JOB: ${said}${items}`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes(`“${amount}”`) && /Which work is this price for/u.test(q))).toBe(true);
  });
  it("questions about one occurrence never cover another occurrence of the same wording (review 7306895569)", () => {
    const questions = parseCaptureFixture("source", "JOB: Total £100 deposit\nITEM: Fit door £100 | QTY: bad | RATE: unknown").questions.map(q => q.question.value);
    expect(questions).toEqual([
      "Confirm disposal and waste allowance", "Confirm rate for Fit door £100", "Confirm quantity for Fit door £100",
      "You said “£100” (source characters 12-15). Which work is this price for? Confirm it before quoting.",
    ]);
  });
  it.each(["Fictional check fit door £100 total", "Fictional check tentative £100 total", "Fictional check superseded £100 total",
    "Fictional check withdrawn £100 total", "Fit Door £100 total"])("words before the amount that are not a job name are still asked about (review 7307029718): %s", said => {
    const questions = parseCaptureFixture("source", `JOB: ${said}\nITEM: Paint walls | £100.00`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("“£100”") && /Which work is this price for/u.test(q))).toBe(true);
  });
  it("one source occurrence gets one question, even when two readings overlap (review 7307029718)", () => {
    const questions = parseCaptureFixture("source", "JOB: Fictional check £100- total\nITEM: Paint walls | £100.00").questions.map(q => q.question.value);
    expect(questions.filter(q => /source characters 22-/u.test(q))).toEqual([
      "You said “£100-” (source characters 22-26). Which work is this price for? Confirm it before quoting.",
    ]);
  });
  it.each(["Fictional Check Downpayment £100 total", "Fictional Check Approximate £100 total", "Fictional Check Retracted £100 total",
    "Fictional Check Demolish Wall £100 total"])("a capitalised word is not a job name (review 7307348658): %s", said => {
    const questions = parseCaptureFixture("source", `JOB: ${said}\nITEM: Paint walls | £100.00`).questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("“£100”") && /Which work is this price for/u.test(q))).toBe(true);
  });
  it.each(["Kitchen £100 job", "Fictional Final Check £100 job", "Upstairs bathroom renovation £100 total"])("room and job-name words before a matching total need no question: %s", said => {
    const questions = parseCaptureFixture("source", `JOB: ${said}\nITEM: Paint walls | £100.00`).questions.map(q => q.question.value);
    expect(questions).toEqual(["Confirm disposal and waste allowance"]);
  });
  it("questions quoting words said twice cover neither occurrence (review 7307348658)", () => {
    const questions = parseCaptureFixture("source", "JOB: Total £100 deposit\nITEM: Total £100 deposit | QTY: bad | RATE: unknown").questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("source characters 12-15"))).toBe(true);
  });
  it("a room-prefixed opening before a verb outside spokenVerb stays an open line, never dropped (review 7307404489)", async () => {
    const { readSpokenJob } = await import("./context-reader.js");
    const text = "kitchen fit door £100 then clean site £200 then paint wall £300";
    const job = parseCaptureFixture("source", text);
    expect(job.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
      ["kitchen fit door £100", null], ["clean site", 20000], ["paint wall", 30000]]);
    expect(job.questions.map(q => q.question.value)).toContain("Confirm price: kitchen fit door £100");
    expect(readSpokenJob("source", text).lines.some(line => /fit door/u.test(line.description.value))).toBe(true);
  });
  it("an unclear room opening priced each never crashes capture; its amount is quoted (review 7308140484)", () => {
    const job = parseCaptureFixture("source", "kitchen fit door £100 each then clean site £200 then paint wall £300");
    expect(job.lines[0]!.unitPricePence.value).toBeNull();
    expect(job.questions.map(q => q.question.value)).toContain("Confirm how many: “kitchen fit door £100 each” is priced at £100 each.");
  });
  it("ordinary work said after make that stays an open, unpriced line in both readers (review 7308140484)", async () => {
    const { readSpokenJob } = await import("./context-reader.js");
    const text = "Paint the walls £400. Make that opening wider for £300";
    for (const lines of [parseCaptureFixture("source", text).lines, readSpokenJob("source", text).lines])
      expect(lines.map(line => [line.description.value.replace(/ £400$/u, ""), line.unitPricePence.value])).toEqual([["Paint the walls", null], ["Make that opening wider", null]]);
  });
  it("any work after make that stays an open line in its place, not only listed adjectives (review 7308415369)", async () => {
    const { readSpokenJob } = await import("./context-reader.js");
    const text = "fit door £100 then make that opening bigger £200 then paint wall £300";
    for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)]) {
      const rows = job.lines.map(line => [line.description.value, line.unitPricePence.value]);
      const open = rows.findIndex(([description]) => /make that opening bigger/u.test(String(description)));
      expect(open).toBeGreaterThan(-1);
      expect(rows[open]![1]).toBeNull();
      expect(rows.findIndex(([description]) => /paint wall/u.test(String(description)))).toBeGreaterThan(open);
    }
  });
  it.each(["make that £200", "make that two hundred", "make that price £200", "make that slightly less"])("a plain price correction adds no open line: %s", async said => {
    const { readSpokenJob } = await import("./context-reader.js");
    const text = `fit door £100 then ${said} then paint wall £300`;
    for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)])
      expect(job.lines.some(line => /^make that/iu.test(line.description.value))).toBe(false);
  });
  it("Reader A keeps recovered work in the room it was said in (review 7308415369)", async () => {
    const { readSpokenJob } = await import("./context-reader.js");
    const job = readSpokenJob("source", "Kitchen: fit door £100, make that opening wider £200. Bathroom: paint wall £300");
    const open = job.lines.find(line => /^make that opening wider$/u.test(line.description.value))!;
    const door = job.lines.find(line => /fit door/u.test(line.description.value))!;
    expect(open).not.toBe(door);
    expect(door.unitPricePence.value).toBeNull();
    const wall = job.lines.find(line => /paint wall/u.test(line.description.value))!;
    expect(open.unitPricePence.value).toBeNull();
    expect(open.areaKey).toBe(door.areaKey);
    expect(open.areaKey).not.toBe(wall.areaKey);
  });
  it.each(["Kitchen: fit door £100. Make that opening wider £200. Paint wall £300", "Kitchen fit door £100, make that opening wider £200, paint wall £300",
    "Kitchen: fit door £100, make that opening wider £200. Bathroom: paint wall £300"])("after a room label the corrected work stays open in both readers, with one open line for the new work: %s", async text => {
    const { readSpokenJob } = await import("./context-reader.js");
    for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)]) {
      const rows = job.lines.map(line => [line.description.value, line.unitPricePence.value]);
      expect(rows.find(([description]) => /fit door/u.test(String(description)))![1]).toBeNull();
      expect(rows.filter(([description]) => /^make that opening wider$/iu.test(String(description)))).toHaveLength(1);
      expect(rows.find(([description]) => /paint wall/iu.test(String(description)))![1]).toBe(30000);
    }
  });
  it("article-led work naming something new stays an open line in both readers (review 7309151466)", async () => {
    const { readSpokenJob } = await import("./context-reader.js");
    const text = "Fit door £100 then make that a wider opening £200 then paint wall £300";
    for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)])
      expect(job.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
        ["Fit door £100 then make that a wider opening £200", null], ["make that a wider opening", null], ["paint wall", 30000]]);
  });
  it.each(["Fit door £100 then make that the front door £200", "Fit doors £100 then make that a pair of doors £200", "Fit door £100 then make that a total of £200"])(
    "an article-led rename of the same item, or a price word, adds no line: %s", async text => {
      const { readSpokenJob } = await import("./context-reader.js");
      for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)])
        expect(job.lines.filter(line => /^make that/iu.test(line.description.value))).toEqual([]);
    });
  it.each([
    ["Fit door £100 then make that a wider opening in the wall £200 then paint wall £300", "make that a wider opening in the wall"],
    ["Fit door £100 then make that a little opening £200 then paint wall £300", "make that a little opening"],
  ])("article-led work with modifiers and prepositions stays an open line in both readers (review 7309438227): %s", async (text, open) => {
    const { readSpokenJob } = await import("./context-reader.js");
    for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)]) {
      expect(job.lines.filter(line => line.description.value === open).map(line => line.unitPricePence.value)).toEqual([null]);
      expect(job.lines.find(line => line.description.value === "paint wall")?.unitPricePence.value).toBe(30000);
    }
  });
  it.each(["Fit door £100. Make that a fire door £200.", "Fit door £100\nMake that a fire door £200", "Fit door £100 then make that a fire door £200",
    "Fit door £100 then make that a little more", "Fit door £100 then make that a bit less £90", "Fit door £100 then make that the same price"])(
    "an article-led rename of the corrected line, punctuated or not, or a price change adds no line (review 7309438227): %s", async text => {
      const { readSpokenJob } = await import("./context-reader.js");
      for (const job of [parseCaptureFixture("source", text), readSpokenJob("source", text)])
        expect(job.lines.filter(line => /^make that/iu.test(line.description.value))).toEqual([]);
    });
  it("an amount quoted without any surrounding source words covers nothing", async () => {
    const { unplacedAmountQuestions } = await import("./capture-fixture-parser.js");
    expect(unplacedAmountQuestions("deposit £100 then door £100", [], ["Is £100 right?"])).toHaveLength(2);
  });
  it("matching with a fractional quantity is the stated total: no question", () => {
    const questions = parseCaptureFixture("source", "JOB: Fictional check £1,200 job\nITEM: Paint walls | QTY: 2.5 | £400.00\nITEM: Protect room | £200.00").questions.map(q => q.question.value);
    expect(questions).toEqual(["Confirm disposal and waste allowance"]);
  });
  it("with an unpriced row is still asked about", () => {
    const questions = parseCaptureFixture("source", "JOB: Fictional check £1,200 job\nITEM: Protect room | £600.00\nITEM: Paint walls").questions.map(q => q.question.value);
    expect(questions.some(q => q.includes("“£1,200”"))).toBe(true);
  });
});
