import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { understoodLabels } from "../context-reader.js";
import type { JobUnderstanding } from "@jobguard/core";
import { ben, comparisonIssues, missingAmounts, questionsOf, readers, sourceId, transcriptCases, withoutPunctuation } from "./no-punctuation.js";

type Finding = { id: string; finding: string; issues: string[] };
const findings = JSON.parse(readFileSync(new URL("./no-punctuation-findings.v1.json", import.meta.url), "utf8")) as Finding[];
const cases = transcriptCases();
const observations: { id: string; issues: string[] }[] = [];

describe("RT-FIX-17 no-punctuation lane", () => {
  it("loads every source and rejects stale or duplicate findings", () => {
    expect(cases).toHaveLength(1607);
    // RT-FIX-21 item 11 closed NOPUNC-N117..N130 RT-04 room-sentence capture findings (10 rows); item 8 (priced words out of
    // capture descriptions) closed 15 more and narrowed 18; repair 4 closed 9 more and moved 18 silent description losses to open-work (the row now carries a price question).
    // #1179 room moves closed 11 more RT-04 room-return findings (NOPUNC-N063..N073) and narrowed 13; a lone "Right then" is no
    // longer a Reader A row (NOPUNC-N260 reader and checked).
    // SQ-ST-03 (#1316) closed 4 more (provisional sums and ranges now ask).
    // XM-2 round 5 closed NOPUNC-N172 reader and checked (a quoted "total £5" is asked the same way in both).
    expect(findings).toHaveLength(646);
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

// Desktop re-review of 33ba1ff6: every appendix input has a words-based
// expectation. The corrected door is open; the independently said wall is £300.
// Totals are retracted, never converted into a correction work item.
describe("RT-FIX-17 repair 3 desktop appendix (58 transcripts)", () => {
  const appendix: [number, string][] = [
    [1, "fit door £100 then make that after checking the labour allowance £200 then paint wall £300"],
    [2, "fit door £100 and then make that after checking the labour allowance £200 then paint wall £300"],
    [3, "fit door £100 next make that after checking the labour allowance £200 then paint wall £300"],
    [4, "fit door £100 also make that after checking the labour allowance £200 then paint wall £300"],
    [5, "fit door £100 and in the bathroom make that after checking the labour allowance £200 then paint wall £300"],
    [6, "fit door £100 in the bathroom make that after checking the labour allowance £200 then paint wall £300"],
    [7, "fit door £100 then actually after checking the labour allowance £200 then paint wall £300"],
    [8, "fit door £100 and then actually after checking the labour allowance £200 then paint wall £300"],
    [9, "fit door £100 next actually after checking the labour allowance £200 then paint wall £300"],
    [10, "fit door £100 also actually after checking the labour allowance £200 then paint wall £300"],
    [11, "fit door £100 and in the bathroom actually after checking the labour allowance £200 then paint wall £300"],
    [12, "fit door £100 in the bathroom actually after checking the labour allowance £200 then paint wall £300"],
    [13, "fit door £100 then call it after checking the labour allowance £200 instead then paint wall £300"],
    [14, "fit door £100 and then call it after checking the labour allowance £200 instead then paint wall £300"],
    [15, "fit door £100 next call it after checking the labour allowance £200 instead then paint wall £300"],
    [16, "fit door £100 also call it after checking the labour allowance £200 instead then paint wall £300"],
    [17, "fit door £100 and in the bathroom call it after checking the labour allowance £200 instead then paint wall £300"],
    [18, "fit door £100 in the bathroom call it after checking the labour allowance £200 instead then paint wall £300"],
    [19, "fit door £100 then no wait after checking the labour allowance £200 then paint wall £300"],
    [20, "fit door £100 and then no wait after checking the labour allowance £200 then paint wall £300"],
    [21, "fit door £100 next no wait after checking the labour allowance £200 then paint wall £300"],
    [22, "fit door £100 also no wait after checking the labour allowance £200 then paint wall £300"],
    [23, "fit door £100 and in the bathroom no wait after checking the labour allowance £200 then paint wall £300"],
    [24, "fit door £100 in the bathroom no wait after checking the labour allowance £200 then paint wall £300"],
    [25, "fit door £100 then sorry after checking the labour allowance £200 then paint wall £300"],
    [26, "fit door £100 and then sorry after checking the labour allowance £200 then paint wall £300"],
    [27, "fit door £100 next sorry after checking the labour allowance £200 then paint wall £300"],
    [28, "fit door £100 also sorry after checking the labour allowance £200 then paint wall £300"],
    [29, "fit door £100 and in the bathroom sorry after checking the labour allowance £200 then paint wall £300"],
    [30, "fit door £100 in the bathroom sorry after checking the labour allowance £200 then paint wall £300"],
    [31, "fit door £100 then hang on after checking the labour allowance £200 then paint wall £300"],
    [32, "fit door £100 and then hang on after checking the labour allowance £200 then paint wall £300"],
    [33, "fit door £100 next hang on after checking the labour allowance £200 then paint wall £300"],
    [34, "fit door £100 also hang on after checking the labour allowance £200 then paint wall £300"],
    [35, "fit door £100 and in the bathroom hang on after checking the labour allowance £200 then paint wall £300"],
    [36, "fit door £100 in the bathroom hang on after checking the labour allowance £200 then paint wall £300"],
    [37, "kitchen all in £500 next make that after checking the labour allowance £600 then paint wall £300"],
    [38, "£500 for the whole job next actually after checking the labour allowance £600 then paint wall £300"],
    [39, "kitchen all in £500 next call it after checking the labour allowance £600 instead then paint wall £300"],
    [40, "£500 for the whole job next no wait after checking the labour allowance £600 then paint wall £300"],
    [41, "kitchen all in £500 next sorry after checking the labour allowance £600 then paint wall £300"],
    [42, "£500 for the whole job next hang on after checking the labour allowance £600 then paint wall £300"],
    [43, "fit door £100, make that after checking the labour allowance £200; paint wall £300"],
    [44, "fit door £100, actually after checking the labour allowance £200; paint wall £300"],
    [45, "fit door £100, call it after checking the labour allowance £200 instead; paint wall £300"],
    [46, "fit door £100, no wait after checking the labour allowance £200; paint wall £300"],
    [47, "fit door £100, sorry after checking the labour allowance £200; paint wall £300"],
    [48, "fit door £100, hang on after checking the labour allowance £200; paint wall £300"],
    [49, "fit door £100 next scratch that then paint wall £300"],
    [50, "fit door £100 next no £200 then paint wall £300"],
    [51, "fit door £100 next oh it's £200 then paint wall £300"],
    [52, "fit door £100 next make that after a quick check £200 then paint wall £300"],
    [53, "kitchen all in £500 next make that after a quick check £600 then paint wall £300"],
    [54, "£500 for the whole job next make that after a quick check £600 then paint wall £300"],
    [55, "fit door £100 also make that on reflection £200 then paint wall £300"],
    [56, "fit door £100 next make that " + "after checking the detailed labour requirements ".repeat(12) + "£200 then paint wall £300"],
    [57, "fit door £100 next actually " + "after checking the detailed labour requirements ".repeat(12) + "£200 then paint wall £300"],
    [58, "fit door £100 next call it " + "after checking the detailed labour requirements ".repeat(12) + "£200 instead then paint wall £300"],
  ];
  it("retains every one of the 58 exact review inputs", () => {
    expect(appendix.map(([id]) => id)).toEqual(Array.from({ length: 58 }, (_, i) => i + 1));
  });
  it.each(appendix)("appendix %i: %s", (id, text) => {
    // The spoken/punctuated clause before the separate wall is the unresolved
    // door description, capped only by the existing 500-character display limit.
    const clause = text.split(/ then paint wall £300|; paint wall £300/u)[0]!;
    const isTotal = [37, 38, 39, 40, 41, 42, 53, 54].includes(id);
    const detachedRoom = [5, 6, 35, 36].includes(id);
    const detachedHang = [33, 42, 48].includes(id);
    const correction = detachedRoom ? clause.slice(clause.indexOf(id < 7 ? "make that" : "hang on"))
      : detachedHang ? clause.slice(clause.indexOf("hang on")) : clause;
    for (const [name, read] of Object.entries(readers)) {
      const output = read(text);
      const door = detachedRoom || id === 48 ? (name === "capture" ? (id === 48 ? "fit door £100," : "fit door £100") : "fit door")
        : id === 33 ? "fit door £100 next" : clause.slice(0, 500);
      expect(output.lines.map(line => [line.description.value, line.unitPricePence.value]), name)
        .toEqual(isTotal ? [["paint wall", 30000]] : [[door, null], ["paint wall", 30000]]);
      const questions = questionsOf(output);
      expect(questions.filter(question => /spoken correction/u.test(question)), name).toEqual([
        `A spoken correction was made: “${correction.slice(0, 380)}”. Check the item, room, quantity and price; is the work in or out?`,
      ]);
      expect(missingAmounts(output, text), name).toEqual([]);
      // The following wall has its own source description and amount, even when
      // the correction exceeds the description/question display limits.
      const wall = output.lines.at(-1)!;
      expect(wall.description.provenance).toEqual({ kind: "extracted", span: {
        sourceId, sourceVersion: 1, start: text.lastIndexOf("paint wall"), end: text.lastIndexOf("paint wall") + 10,
      } });
      expect(wall.unitPricePence.provenance).toEqual({ kind: "extracted", span: {
        sourceId, sourceVersion: 1, start: text.lastIndexOf("£300"), end: text.length,
      } });
      if ("areaPrices" in output) {
        expect(output.areaPrices, name).toEqual([]);
        expect(output.wholeJobPrice, name).toBeNull();
        expect(output.lines.at(-1)!.areaKey, name).toBe(text.includes("bathroom") ? "bathroom" : text.startsWith("kitchen") ? "kitchen" : "whole-job");
        if (!isTotal) expect(output.lines[0]!.areaKey, name)
          .toBe(text.includes("bathroom") && !detachedRoom ? "bathroom" : "whole-job");
      }
    }
  });
});

describe("RT-FIX-17 any words before a correction amount", () => {
  const cues = ["make that", "actually", "call it", "no wait", "sorry", "I mean", "hang on", "scratch that", "or rather"];
  it.each(cues)("%s keeps noun-led, verb-led and unbounded filler in the correction", cue => {
    for (const filler of ["a fire door", "after a quick check", "on reflection", "fit a fire door and paint its frame", "after checking the detailed labour requirements ".repeat(12)]) {
      for (const opening of ["Fit door £100", "kitchen all in £500", "£500 for the whole job"]) {
        const correction = `${opening} next ${cue} ${filler} ${opening === "Fit door £100" ? "£200" : "£600"}${cue === "call it" ? " instead" : ""}`;
        const text = `${correction} then paint wall £300`;
        for (const [name, read] of Object.entries(readers)) {
          const output = read(text);
          const total = opening !== "Fit door £100";
          // Hang is also a work verb, but its correction cue cannot start priced work.
          const door = cue === "hang on" ? "Fit door £100 next" : correction.slice(0, 500);
          expect(output.lines.map(line => [line.description.value, line.unitPricePence.value]), `${cue}/${name}`)
            .toEqual(total ? [["paint wall", 30000]] : [[door, null], ["paint wall", 30000]]);
          expect(questionsOf(output).some(question => /spoken correction/u.test(question)), name).toBe(true);
          expect(missingAmounts(output, text), name).toEqual([]);
          if ("areaPrices" in output) {
            expect(output.areaPrices, name).toEqual([]);
            expect(output.wholeJobPrice, name).toBeNull();
          }
        }
      }
    }
  });
  it("pins GitHub comment 4732547140 without inventing a second fire-door line", () => {
    const text = "Fit door £100 next make that a fire door £200";
    for (const [name, read] of Object.entries(readers)) {
      const output = read(text);
      expect(output.lines.map(line => [line.description.value, line.unitPricePence.value]), name).toEqual([[text, null]]);
      expect(questionsOf(output).filter(question => /spoken correction/u.test(question)), name).toEqual([
        `A spoken correction was made: “${text}”. Check the item, room, quantity and price; is the work in or out?`,
      ]);
      expect(missingAmounts(output, text), name).toEqual([]);
    }
  });
});

describe("#1127 review 7309751104: the Smith house without punctuation keeps every piece of work and every amount", () => {
  const smith = "Smith house refurb. In the kitchen rip out the old units and fit new ones for 2400, tile the floor about 12 square metres at 60 a metre. Upstairs bathroom strip out, new suite supply and fit 3200, and get the sparky to move two sockets. Paint the hallway and landing, two coats, 650.";
  it.each(["reader", "checked"] as const)("%s: priced work keeps its price, and each bare amount is asked about on its own work", reader => {
    const job = readers[reader](withoutPunctuation(smith)) as JobUnderstanding;
    const line = (words: string) => job.lines.find(row => row.description.value.includes(words));
    expect(line("fit new ones")?.unitPricePence.value).toBe(240000);
    expect([line("tile the floor")?.quantity.value, line("tile the floor")?.unitPricePence.value]).toEqual(["12", 6000]);
    for (const words of ["rip out the old units", "strip out", "new suite", "move two sockets", "paint the hallway and landing"]) expect(line(words), words).toBeDefined();
    const asked = job.questions.map(question => JSON.stringify(question)).join("\n");
    // A bare number is never taken as a price without "for", "£" or a sentence break; it is asked about, never lost.
    expect(asked).toMatch(/Is 3200 the price for “[^”]*new suite supply and fit”/u);
    expect(asked).toMatch(/Is 650 the price for “paint the hallway and landing two coats”/u);
    expect(line("paint the hallway and landing")?.unitPricePence.value).toBeNull();
  });
});
