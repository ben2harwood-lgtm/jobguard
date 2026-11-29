import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { understoodLabels } from "../context-reader.js";
import { ben, comparisonIssues, missingAmounts, questionsOf, readers, sourceId, transcriptCases, withoutPunctuation } from "./no-punctuation.js";

type Finding = { id: string; finding: string; issues: string[] };
const findings = JSON.parse(readFileSync(new URL("./no-punctuation-findings.v1.json", import.meta.url), "utf8")) as Finding[];
const cases = transcriptCases();
const observations: { id: string; issues: string[] }[] = [];

describe("RT-FIX-17 no-punctuation lane", () => {
  it("loads every source and rejects stale or duplicate findings", () => {
    expect(cases).toHaveLength(1607);
    expect(findings).toHaveLength(710);
    expect(new Set(cases.map(row => row.id)).size).toBe(cases.length);
    expect(new Set(findings.map(row => row.id)).size).toBe(findings.length);
    expect(cases.some(row => row.id.includes("held-out-2.v1.json"))).toBe(true);
    expect(cases.filter(row => row.id.startsWith("golden/"))).toHaveLength(32);
    const ids = new Set(cases.flatMap(row => Object.keys(readers).map(reader => `${row.id}/${reader}`)));
    const report = readFileSync(new URL("../../../../docs/testing/spoken-quote-hardening/FINDINGS.md", import.meta.url), "utf8");
    for (const row of findings) {
      expect(ids.has(row.id), row.id).toBe(true);
      expect(row.issues.length).toBeGreaterThan(0);
      expect(report, row.id).toContain(row.finding);
    }
  });
  for (const row of cases) for (const [reader, read] of Object.entries(readers)) {
    const id = `${row.id}/${reader}`;
    const finding = findings.find(finding => finding.id === id);
    it(`${id}${finding ? ` [expected failure ${finding.finding}]` : ""}`, () => {
      const stripped = withoutPunctuation(row.text);
      let issues: string[];
      try { issues = comparisonIssues(read(row.text), read(stripped)); }
      catch (error) { issues = [`rejected:${error instanceof Error && "code" in error ? error.code : String(error)}`]; }
      observations.push({ id, issues });
      // Exact failed contracts only; repaired findings and extra failures both fail.
      expect(issues, id).toEqual(finding?.issues ?? []);
    });
    it(`${id} conserves every amount in original and stripped speech`, () => {
      for (const text of [row.text, withoutPunctuation(row.text)]) {
        let output;
        try { output = read(text); } catch (error) {
          // Rejected oversized/invalid sources are enforced in the lane above.
          expect(finding?.issues.some(issue => issue.startsWith("rejected:")), id).toBe(true);
          continue;
        }
        expect(missingAmounts(output, text), id).toEqual([]);
      }
    });
  }
  it("reports every result and open cause", () => {
    const causes: Record<string, number> = {};
    for (const row of observations) for (const issue of row.issues) causes[issue] = (causes[issue] ?? 0) + 1;
    console.info("RT_FIX_17_NOPUNC", JSON.stringify({ transcripts: cases.length, outputs: observations.length,
      pass: observations.filter(row => !row.issues.length).length, expectedFailures: findings.length, unexpected: observations.filter(row => JSON.stringify(row.issues) !== JSON.stringify(findings.find(finding => finding.id === row.id)?.issues ?? [])).length, causes }));
    expect(observations).toHaveLength(cases.length * 3);
  });
});

describe("NOPUNC-F001 Ben's preview try", () => {
  for (const [name, read] of Object.entries(readers)) it(`${name} keeps all four exact work items`, () => {
    const output = read(ben);
    expect(output.title.value).toBe("Work described in your words");
    expect(output.lines.map(line => line.description.value)).toEqual(["take out the old units", "fit six new doors", "tile the floor", "paint the hallway"]);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([40000, null, 20000, null]);
    expect(output.lines[1]!.quantity.value).toBe("6");
    const labels = understoodLabels(sourceId, ben, output.lines.map(line => ({ description: line.description.value,
      start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null })));
    expect(labels.map(label => label.room)).toEqual(["Kitchen", "Kitchen", "Bathroom", "Hallway"]);
    const questions = questionsOf(output);
    for (const words of ["fit six new doors", "paint the hallway"]) expect(questions.some(question => /price/iu.test(question) && question.includes(words))).toBe(true);
    expect(missingAmounts(output, ben)).toEqual([]);
  });
  it("the conservation assertion detects a price hidden in a title or lost after description truncation", () => {
    const output = readers.capture(ben);
    output.title.value = "four hundred pounds";
    output.lines[0]!.unitPricePence.value = null;
    expect(missingAmounts(output, ben)).toEqual(["42:four hundred pounds"]);
  });
});

describe("RT-FIX-17 shared guards", () => {
  it.each([
    { text: "Fit door £100 next make that with labour £200 then paint wall £300",
      correction: "Fit door £100 next make that with labour £200", capture: ["Fit door £100 next make that with labour £200", "paint wall"], reader: ["Fit door £100 next make that with labour £200", "paint wall"], prices: [null, 30000] },
    { text: "£500 for the whole job next make that with labour £600 then fit door",
      correction: "£500 for the whole job next make that with labour £600", capture: ["fit door"], reader: ["fit door"], prices: [null] },
    { text: "Kitchen all in £500 next make that with labour £600 then paint wall £300",
      correction: "Kitchen all in £500 next make that with labour £600", capture: ["paint wall"], reader: ["paint wall"], prices: [30000] },
    { text: "Fit door £100 then paint wall £300 actually the door should be £200",
      correction: "actually the door should be £200", capture: ["Fit door £100", "paint wall"], reader: ["Fit door", "paint wall"], prices: [null, 30000] },
    { text: "Fit door £100 then call it £200 instead then paint wall £300",
      correction: "Fit door £100 then call it £200 instead", capture: ["Fit door £100 then call it £200 instead", "paint wall"], reader: ["Fit door £100 then call it £200 instead", "paint wall"], prices: [null, 30000] },
  ])("pins the desktop correction: $text", ({ text, correction, capture, reader, prices }) => {
    for (const [name, read] of Object.entries(readers)) {
      const output = read(text);
      expect(output.lines.map(line => line.description.value), name).toEqual(name === "capture" ? capture : reader);
      expect(output.lines.map(line => line.unitPricePence.value), name).toEqual(prices);
      if ("areaPrices" in output) {
        expect(output.areaPrices, name).toEqual([]);
        expect(output.wholeJobPrice, name).toBeNull();
      }
      expect(questionsOf(output).filter(question => /spoken correction/u.test(question)), name).toEqual([
        `A spoken correction was made: “${correction}”. Check the item, room, quantity and price; is the work in or out?`,
      ]);
      expect(missingAmounts(output, text), name).toEqual([]);
    }
  });
  it.each([
    { text: "Tile the floor. Six grand for the whole job.", missing: "16:Six grand", description: "Tile the floor", areaPrices: [],
      wholeJobPrice: { pence: 600000, provenance: { kind: "extracted", span: { sourceId, sourceVersion: 1, start: 16, end: 25 } } } },
    { text: "In the bathroom tile the floor. Bathroom all in six grand.", missing: "48:six grand", description: "tile the floor",
      areaPrices: [{ areaKey: "bathroom", pence: 600000, provenance: { kind: "extracted", span: { sourceId, sourceVersion: 1, start: 48, end: 57 } } }], wholeJobPrice: null },
  ])("placed totals need no unassigned-amount question: $text", ({ text, missing, description, areaPrices, wholeJobPrice }) => {
    for (const read of [readers.reader, readers.checked]) {
      const output = read(text);
      if (!("areaPrices" in output)) throw new Error("Expected understanding");
      expect(output.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([[description, null]]);
      expect(output.areaPrices).toEqual(areaPrices);
      expect(output.wholeJobPrice).toEqual(wholeJobPrice);
      expect(output.questions).toEqual([]);
      expect(missingAmounts(output, text)).toEqual([]);
      output.wholeJobPrice = null;
      output.areaPrices = [];
      expect(missingAmounts(output, text)).toEqual([missing]);
    }
  });
  it.each(["then", "and then", "next", "also"])("splits the spoken join %s without moving the room backwards", join => {
    for (const read of Object.values(readers)) {
      const text = `in the kitchen remove units for four hundred pounds ${join} in the bathroom tile the floor for two hundred pounds`;
      const output = read(text);
      expect(output.lines.map(line => line.description.value)).toEqual(["remove units", "tile the floor"]);
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([40000, 20000]);
      expect(understoodLabels(sourceId, text, output.lines.map(line => ({ description: line.description.value,
        start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null }))).map(label => label.room)).toEqual(["Kitchen", "Bathroom"]);
    }
  });
  it("keeps an unfamiliar unpriced first work clause and asks before pricing it", () => {
    for (const read of Object.values(readers)) {
      const output = read("caulk around the bath then fit six new doors");
      expect(output.title.value).toBe("Work described in your words");
      expect(output.lines.map(line => line.description.value)).toEqual(["caulk around the bath", "fit six new doors"]);
      expect(output.lines[1]!.quantity.value).toBe("6");
      expect(questionsOf(output).some(question => /price/iu.test(question) && question.includes("caulk"))).toBe(true);
    }
  });
  it.each(["one pound", "three grand", "£-450", "£1.234", "£999999999999999999999"])("keeps unsupported amount %s explicit", amount => {
    for (const read of Object.values(readers)) {
      const text = `seal the bath for ${amount} then paint the wall`;
      const output = read(text);
      expect(missingAmounts(output, text)).toEqual([]);
      expect(questionsOf(output).some(question => question.includes(amount))).toBe(true);
    }
  });
  it("keeps an amount beyond a shortened description in an explicit bounded question", () => {
    for (const read of Object.values(readers)) {
      const text = `fit door ${"with the agreed details ".repeat(30)}£123.45`;
      const output = read(text);
      expect(missingAmounts(output, text)).toEqual([]);
      for (const question of questionsOf(output)) expect(question.length).toBeLessThanOrEqual(500);
    }
  });
  it("rechecks conservation after the numeric checker clears a formerly placed price", () => {
    const text = "fit door £250";
    const output = readers.reader(text);
    output.lines[0]!.unitPricePence.value = null;
    output.questions = [];
    expect(missingAmounts(output, text)).toEqual(["9:£250"]);
  });
});
