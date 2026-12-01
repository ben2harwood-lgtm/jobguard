import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";
import { amountAccounting } from "./amount-accounting.js";
import { questionsOf, readers } from "./no-punctuation.js";

// RT-FIX-19 round 4 (Ben allowed, 30 Nov 07:00): the desktop review 7264373164 P1s and P2s, Codex 4733575911 and the
// sentence-split title. Each case failed before the fix.
const names = Object.keys(readers) as (keyof typeof readers)[];
const prices = (text: string, name: keyof typeof readers) => readers[name](text).lines.map(line => [line.description.value, line.unitPricePence.value]);

describe("RT-FIX-19 round 4", () => {
  it("1: a sentence-split first clause keeps its title in capture (as on sqpv)", () => {
    const text = "Paint the hall, stairs and landing. Paint the woodwork in gloss. It should take four days.";
    expect(parseCaptureFixture("s", text).title.value).toBe("Paint the hall, stairs and landing");
  });
  it.each(names)("2: %s reads 'make that price … £200' as a correction, never new work", name => {
    const output = readers[name]("Fit the door £100. Make that price for the same work £200.");
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(questionsOf(output).filter(q => /^A spoken correction/u.test(q))).toHaveLength(1);
  });
  it.each(names)("3: %s cancels the named door in run-on speech and keeps the wall", name => {
    expect(prices("Fit door £100 then paint wall £300 cancel that door", name).find(([d]) => /wall/u.test(String(d)))?.[1]).toBe(30000);
    expect(prices("Fit door £100 then paint wall £300 cancel that door", name).find(([d]) => /door/u.test(String(d)))?.[1] ?? null).toBeNull();
  });
  it.each(names)("3: %s 'Cancel the front door' clears only the front door", name => {
    const rows = prices("Fit the front door £100. Fit the back door £120. Cancel the front door.", name);
    expect(rows.find(([d]) => /front/u.test(String(d)))?.[1] ?? null).toBeNull();
    expect(rows.find(([d]) => /back/u.test(String(d)))?.[1]).toBe(12000);
  });
  it.each(names)("4: %s keeps unpriced work open instead of matching a title total", name => {
    const text = "JOB: Kitchen refit £300\nITEM: Fit units | £300\nPaint the ceiling.";
    const output = readers[name](text);
    expect("wholeJobPrice" in output ? output.wholeJobPrice : null).toBeNull();
    const said = [output.lines.map(line => line.description.value).join(" "), ...questionsOf(output)].join(" ");
    if ("areas" in output) {
      expect(said).toMatch(/ceiling/iu);
      expect(output.areas.map(area => area.name.value)).toContain("Kitchen");
    } else expect(questionsOf(output).some(q => q.includes("£300") && !/Fit units/u.test(q))).toBe(true);
  });
  it("6: the structured shortcut compares by structure, so reordered keys keep the £30,000 row total", () => {
    const text = "JOB: Fictional £30,000 job\nITEM: Paint walls | QTY:5 | UNIT:room | £6000.00";
    const { timeline: _t, ...understanding } = readSpokenJob("s", text);
    const reorder = (value: unknown): unknown => Array.isArray(value) ? value.map(reorder)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reorder(v)])) : value;
    const plain = checkSpokenNumbers(understanding, text), shuffled = checkSpokenNumbers(reorder(understanding) as typeof understanding, text);
    expect(plain.lines.map(l => [l.quantity.value, l.unitPricePence.value])).toEqual([["5", 600000]]);
    expect(shuffled.lines.map(l => [l.quantity.value, l.unitPricePence.value])).toEqual([["5", 600000]]);
  });
  it.each(["plus materials", "+ materials", "materials extra", "labour only"])("7: a title total with %j never takes the sum-match shortcut", words => {
    const text = `JOB: Kitchen £30,000 ${words}\n${["Protect room", "Prepare walls", "Paint walls", "Finish trim", "Clean site"].map(d => `ITEM: ${d} | £6000.00`).join("\n")}`;
    for (const name of names) {
      const output = readers[name](text);
      expect("wholeJobPrice" in output ? output.wholeJobPrice : null, name).toBeNull();
      expect(questionsOf(output).some(q => q.includes("£30,000")), name).toBe(true);
    }
  });
  it.each(names)("8: %s keeps £100 and £1000 apart: the original price is asked about on its own", name => {
    const text = "Fit door £100. Make that £1000.";
    const output = readers[name](text);
    const accounting = amountAccounting(output, text);
    expect(accounting.issues).toEqual([]);
    expect(questionsOf(output).some(q => /£100(?![\d,.])/u.test(q) || q.includes("source characters 10-13"))).toBe(true);
  });
  it.each(names)("9: %s survives a zero-width prefix: make-that work stays open and every amount is asked (coordinator ruling 1 Dec)", name => {
    const text = "​Kitchen fit units £1,200 and make that cupboard door shut properly £50";
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).not.toContain(5000);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
});

// RT-FIX-19 round 5 (Ben allowed, 30 Nov 14:31): desktop review of 014cafe0, P1s. Each case failed before the fix.
describe("RT-FIX-19 round 5", () => {
  it.each(names)("1: %s run-on 'cancel the front door' clears the front door and keeps the back door's £120", name => {
    const rows = prices("Fit the front door £100 then fit the back door £120 cancel the front door", name);
    expect(rows.find(([d]) => /front/u.test(String(d)))?.[1] ?? null).toBeNull();
    expect(rows.find(([d]) => /back/u.test(String(d)))?.[1]).toBe(12000);
  });
  it.each(names)("2: %s reads 'make that labour rate higher at £200' as a correction: both amounts stay open", name => {
    const output = readers[name]("Fit the door £100. Make that labour rate higher at £200.");
    // Coordinator ruling (1 Dec 10:40): the work words may also stay as an open line; nothing is priced.
    expect(output.lines.map(line => line.unitPricePence.value).every(pence => pence === null)).toBe(true);
    expect(questionsOf(output).some(q => /^A spoken correction/u.test(q))).toBe(true);
  });
  it.each(names.flatMap(name => ["Scrap", "Scratch", "Cancel", "Forget"].map(verb => [name, verb] as const)))("3: %s '%s the door.' clears the door and keeps the wall", (name, verb) => {
    const rows = prices(`Fit door £100. Paint wall £300. ${verb} the door.`, name);
    expect(rows.map(([, pence]) => pence)).toEqual([null, 30000]);
  });
});

describe("RT-FIX-19 round 5 P2s", () => {
  it.each(names)("4: %s asks about each occurrence of a repeated figure on its own", name => {
    const text = "Fit door £100. Make that £120. Paint wall £120. Make that £150.";
    const output = readers[name](text);
    expect(amountAccounting(output, text).issues).toEqual([]);
    expect(questionsOf(output).some(q => q.includes("source characters 43-46"))).toBe(true);
    // Removing the wall's own question leaves its £120 unaccounted for.
    const withoutWall = { ...output, questions: output.questions.filter(q => !("text" in q ? q.text : q.question.value).includes("source characters 43-46")) } as typeof output;
    expect(amountAccounting(withoutWall, text).issues).not.toEqual([]);
  });
  it.each(names.flatMap(name => ["JOB: Kitchen refit £300 deposit", "JOB: Kitchen refit deposit £300", "JOB: Kitchen refit, £300 deposit"].map(title => [name, title] as const)))(
    "5: %s never takes a deposit as the whole-job price: %s", (name, title) => {
      const output = readers[name](`${title}\nITEM: Fit units | £300`);
      expect("wholeJobPrice" in output ? output.wholeJobPrice : null).toBeNull();
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
      expect(questionsOf(output).some(q => q.includes("£300"))).toBe(true);
    });
  it("6: an item that names its room keeps it under a matching title total", () => {
    const job = readSpokenJob("s", "JOB: Kitchen Project £300 total\nITEM: Tile the bathroom floor | £300");
    expect(job.lines.map(line => job.areas.find(area => area.key === line.areaKey)?.name.value)).toEqual(["Bathroom"]);
    const titled = readSpokenJob("s", "JOB: Kitchen Project £300 total\nITEM: Fit units | £300");
    expect(titled.lines.map(line => titled.areas.find(area => area.key === line.areaKey)?.name.value)).toEqual(["Kitchen"]);
  });
  it.each(names)("7: %s reads an indented record the same as capture", name => {
    const output = readers[name]("  JOB: Kitchen Project £300 total\n  ITEM: Fit units | £300");
    expect("wholeJobPrice" in output ? output.wholeJobPrice?.pence : null).toBe(30000);
    expect(output.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([["Fit units", 30000]]);
  });
});

// RT-FIX-19 round 6 (Ben's allowance file, 30 Nov 20:51): desktop review 7290265018. Each case failed before the fix.
describe("RT-FIX-19 round 6", () => {
  const priced = (output: ReturnType<(typeof readers)[keyof typeof readers]>) => output.lines.map(line => line.unitPricePence.value);
  it.each(names)("1: %s 'make that slightly higher at £120' adjusts a price: both amounts open, no second item", name => {
    const output = readers[name]("Fit the door £100. Make that slightly higher at £120.");
    expect(priced(output)).toEqual([null]);
  });
  // Coordinator ruling (1 Dec 10:40): after a priced line, make-that work may be a correction: both open and asked.
  it.each(names)("2: %s 'Make that door fit properly for £200' after the frame: both open and asked", name => {
    const text = "Paint the frame £100. Make that door fit properly for £200.";
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value).every(pence => pence === null)).toBe(true);
    expect(output.lines.some(line => /door fit properly/u.test(line.description.value))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(names)("3: %s a withdrawal repeating the door's price opens only the door", name => {
    const rows = prices("Fit door £100 then paint wall £300 cancel the door at £100", name);
    expect(rows.find(([d]) => /door/u.test(String(d)))?.[1] ?? null).toBeNull();
    expect(rows.find(([d]) => /wall/u.test(String(d)))?.[1]).toBe(30000);
  });
  it.each(names)("3: %s two doors and 'Cancel the door.' price neither and ask about both", name => {
    const text = "Fit door £100. Fit door £120. Cancel the door.";
    const output = readers[name](text);
    expect(priced(output).every(pence => pence === null)).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(names)("4: %s a payment already made is never the whole-job price", name => {
    const output = readers[name]("JOB: Kitchen refit, customer already paid £300\nITEM: Fit units | £300");
    expect("wholeJobPrice" in output ? output.wholeJobPrice : null).toBeNull();
    expect(questionsOf(output).some(q => q.includes("£300"))).toBe(true);
  });
  it.each(names)("5: %s asks about the door's original £100 although the wall also says £100", name => {
    const text = "Fit door £100. Make that £120. Paint wall at about £100.";
    const output = readers[name](text);
    expect(questionsOf(output).some(q => q.includes("source characters 10-13"))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it("6: an added review question never changes a structured draft's money", () => {
    const text = "JOB: Fictional £300 job\nITEM: Paint walls | QTY:3 | UNIT:room | £100.00";
    const { timeline: _t, ...understanding } = readSpokenJob("s", text);
    const asked = { ...understanding, questions: [...understanding.questions, { text: "Check access with the customer" }] };
    const checked = checkSpokenNumbers(asked, text);
    expect(checked.lines.map(line => [line.quantity.value, line.unitPricePence.value])).toEqual([["3", 10000]]);
    expect(checked.questions.map(q => q.text)).toContain("Check access with the customer");
  });
  it("7: the accounting check fails when two fixed prices are swapped between their citations", () => {
    const text = "Fit door £100. Paint wall £300.";
    const output = readers.capture(text);
    const swapped = { ...output, lines: [{ ...output.lines[0]!, unitPricePence: { ...output.lines[0]!.unitPricePence, value: 30000 } }, { ...output.lines[1]!, unitPricePence: { ...output.lines[1]!.unitPricePence, value: 10000 } }] } as typeof output;
    expect(amountAccounting(output, text).issues).toEqual([]);
    expect(amountAccounting(swapped, text).issues).not.toEqual([]);
  });
});

// RT-FIX-19 round 7 (Ben allowed, 1 Dec 09:14): desktop review 7303375800. Each case failed before the fix.
describe("RT-FIX-19 round 7", () => {
  it.each(names.flatMap(name => ["estimate", "budget"].map(word => [name, word] as const)))("1: %s 'Make that %s higher at £120' is a correction: both amounts open", (name, word) => {
    const output = readers[name](`Fit the door £100. Make that ${word} higher at £120.`);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null]);
  });
  // Coordinator ruling (1 Dec 10:40): run-on words after "make that" stay a correction; £300 is asked, never put on the
  // make-that work, and nothing is lost.
  it.each(names)("2: %s 'Make that wall good paint the hall £300' never puts £300 on the wall and asks about it", name => {
    const text = "Make that wall good paint the hall £300";
    const output = readers[name](text);
    expect(output.lines.filter(line => /wall good/u.test(line.description.value) && !/hall/u.test(line.description.value)).map(line => line.unitPricePence.value)).not.toContain(30000);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(names)("3: %s a run-on 'cancel the door' after two doors asks which, and keeps both prices", name => {
    const text = "Fit the front door £100 then fit the back door £120 cancel the door";
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([10000, 12000]);
    expect(questionsOf(output).some(q => /Which line did you mean/u.test(q))).toBe(true);
  });
  it.each(names)("4: %s asks about the original 'ten pounds' although the correction says 'a hundred and ten pounds'", name => {
    const text = "Fit door ten pounds. Make that a hundred and ten pounds.";
    const output = readers[name](text);
    expect(questionsOf(output).some(q => q.includes("source characters 10-19"))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(names)("5: %s keeps a labelled budget in the title open", name => {
    const output = readers[name]("JOB: Kitchen budget £300\nITEM: Fit units | £300");
    expect("wholeJobPrice" in output ? output.wholeJobPrice : null).toBeNull();
    expect(questionsOf(output).some(q => q.includes("£300"))).toBe(true);
  });
});

// Merge of rt-fix-17 (#1127) 333552f8d: a header amount needs a plain total cue as well as RT-FIX-19's whole-job rule.
describe("RT-FIX-19 with rt-fix-17's stated-total allow-lists", () => {
  it.each(names.flatMap(name => ["JOB: Kitchen refit £300", "JOB: Fixed job £300", "JOB: Extension to kitchen £300", "JOB: Fictional Check Downpayment £300 total", "JOB: Demolish Wall £300 total", "JOB: Kitchen Approximate £300 total"].map(title => [name, title] as const)))(
    "%s asks about a bare header amount: %s", (name, title) => {
      const text = `${title}\nITEM: Fit units | £300`;
      const output = readers[name](text);
      expect("wholeJobPrice" in output ? output.wholeJobPrice ?? null : null).toBeNull();
      expect(questionsOf(output).some(q => q.includes("£300"))).toBe(true);
      expect(amountAccounting(output, text).issues).toEqual([]);
    });
});

// RT-FIX-19 repair (Ben allowed, 1 Dec 10:07): desktop review 7309152189 P1. A structured ITEM line said with a
// correction or withdrawal never keeps its price, so it can't confirm the JOB total. Each case failed before the fix.
describe("RT-FIX-19: corrected or withdrawn ITEM lines in a structured record", () => {
  it.each(names.flatMap(name => ["Cancel fit door", "Fit door, scratch that", "Make that fit door", "Not doing the door"].map(item => [name, item] as const)))(
    "%s: 'ITEM: %s | £300' is open and asked, and the £300 total is not confirmed", (name, item) => {
      const text = `JOB: Kitchen £300 total\nITEM: ${item} | £300`;
      const output = readers[name](text);
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect("wholeJobPrice" in output ? output.wholeJobPrice ?? null : null).toBeNull();
      expect(questionsOf(output).some(q => /^A spoken correction/u.test(q))).toBe(true);
      expect(amountAccounting(output, text).issues).toEqual([]);
    });
  it.each(names.flatMap(name => ["Fit door | £300 | cancel", "Fit door | NOTE: scratch that | £300"].map(item => [name, item] as const)))(
    "%s: a correction in another cell ('ITEM: %s') keeps no price either (pre-review 7309408730)", (name, item) => {
      const text = `JOB: Kitchen £300 total\nITEM: ${item}`;
      const output = readers[name](text);
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect("wholeJobPrice" in output ? output.wholeJobPrice ?? null : null).toBeNull();
      expect(amountAccounting(output, text).issues).toEqual([]);
    });
  it.each(names)("%s: an ordinary ITEM line still matches its total", name => {
    const output = readers[name]("JOB: Kitchen £300 total\nITEM: Fit door | £300");
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
  });
});

// RT-FIX-19 round 8 (Ben allowed, 1 Dec 10:07; round 2 of 3): desktop review 7309772300.
describe("RT-FIX-19 round 8", () => {
  it.each(names.flatMap(name => ["Fit door £100 then paint wall £300 cancel the door at £150", "Fit door £100. Paint wall £300. Cancel the door at £150."].map(text => [name, text] as const)))(
    "P1 %s: a named cancel with a new amount clears the door, keeps the wall: %s", (name, text) => {
      const output = readers[name](text);
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
      expect(questionsOf(output).some(q => /^A spoken correction/u.test(q))).toBe(true);
      expect(amountAccounting(output, text).issues).toEqual([]);
    });
  it.each(names)("P2 %s: the same correction said twice keeps a position question for each £120", name => {
    const text = "Fit door £100. Make that £120. Paint wall £200. Make that £120.";
    const output = readers[name](text);
    expect(questionsOf(output).some(q => q.includes("source characters 26-29"))).toBe(true);
    expect(questionsOf(output).some(q => q.includes("source characters 59-62"))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
});

// RT-FIX-19 round 8 (coordinator, 11:44): differential/mix/972. Work said after a named cancellation's own clause stays on
// a line ("… scratch that … then Fit door 200 pounds"), never lost.
describe("RT-FIX-19 round 8: work after a cancellation", () => {
  it.each(names.flatMap(name => [0, 60, 401].map(filler => [name, filler] as const)))("%s keeps 'then Fit door' (filler %i)", (name, filler) => {
    const pad = "the details include ".repeat(60).slice(0, filler);
    const text = `tile floor £1,200.50.make that ${pad}a hundred and twenty.paint wall £1,200.50, scratch that ${pad}a hundred and twenty then Fit door 200 pounds`;
    const output = readers[name](text);
    expect(output.lines.some(line => /Fit door/u.test(line.description.value))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
});

// RT-FIX-19 round 8 (pre-review on e00b52020 P1): a cancellation naming two earlier items cancels both.
describe("RT-FIX-19 round 8: a cancellation naming several items", () => {
  it.each(names.flatMap(name => ["cancel the door and the wall", "scratch the wall and the door"].map(said => [name, said] as const)))("%s: '%s' opens both lines and asks", (name, said) => {
    const text = `Fit door £100 then paint wall £300 ${said}`;
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
    expect(questionsOf(output).filter(q => /^A spoken correction/u.test(q)).length).toBeGreaterThanOrEqual(1);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
});
describe("RT-FIX-19 round 8: a cancellation where one name matches nothing (coordinator fail-safe)", () => {
  it.each(names)("%s: '…cancel the door and the roof' opens the door and the wall, and asks about the roof", name => {
    const text = "Fit door £100 then paint wall £300 cancel the door and the roof";
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
    expect(questionsOf(output).some(q => /^A spoken correction/u.test(q) && /roof/u.test(q))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
});

// RT-FIX-19 round 9 (Ben allowed, 1 Dec 10:07; round 3 of 3): pre-review 7310502526. New work after a several-name
// cancellation never splits the names, so no cancelled item keeps its price.
describe("RT-FIX-19 round 9: work after a several-name cancellation", () => {
  const forms = ["Fix roof £500. Fit door £100. Paint wall £300. Cancel the door and the roof then fit a fence for £50.",
    "Fix roof £500. Fit door £100. Paint wall £300. Cancel the door and the roof, then fit a fence for £50.",
    "Fix roof £500. Fit door £100. Paint wall £300. Cancel the door and the roof, fit a fence £50.",
    "fix roof five hundred pounds fit door a hundred pounds paint wall three hundred pounds cancel the door and the roof then fit a fence for 50 pounds"];
  it.each(names.flatMap(name => forms.map(text => [name, text] as const)))("%s: %s", (name, text) => {
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null, null, 30000, 5000]);
    expect(questionsOf(output).some(q => /^A spoken correction/u.test(q) && /roof/u.test(q))).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(names)("%s: with no roof line, the followed line opens and the fence keeps £50", name => {
    const text = "Fit door £100. Paint wall £300. Cancel the door and the roof then fit a fence for £50.";
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null, null, 5000]);
    expect(questionsOf(output).some(q => /^A spoken correction/u.test(q) && /roof/u.test(q))).toBe(true);
  });
});

// RT-FIX-19 round 10 (coordinator, under Ben's full autonomy, 1 Dec 12:17): pre-review 7310926890. The cancel-list guard
// never swallows a later priced item, never holds across "then", and only counts a withdrawal verb that leads its clause.
describe("RT-FIX-19 round 10: a cancellation never swallows the next priced item", () => {
  const kept = [
    ["Fit door £100. Paint wall £300. Cancel the door, new boiler £2000.", 200000],
    ["Fit door £100. Paint wall £300. Scratch that, new boiler £2000.", 200000],
    ["Fit door £100. Paint wall £300. Cancel the door then new boiler £2000.", 200000],
    ["Fit door £100. Paint wall £300. Cancel the door, in the kitchen fit units £2000.", 200000],
    ["Clear the scrap from the yard, new gate £200.", 20000],
    ["Strip out and scrap the old units, new worktops £800.", 80000],
  ] as const;
  it.each(names.flatMap(name => kept.map(([text, pence]) => [name, text, pence] as const)))("%s keeps the new priced item: %s", (name, text, pence) => {
    expect(readers[name](text).lines.map(line => line.unitPricePence.value)).toContain(pence);
  });
  // Every pre-review form: no amount is ever lost silently. Each one is kept on a line or quoted in a question.
  const forms = [...kept.map(([text]) => text),
    "Fit door £100. Paint wall £300. Cancel the door, plastering the hall £300.", "Fit door £100. Paint wall £300. Cancel the door, decorating the lounge £600.",
    "Fit door £100. Paint wall £300. Forget the door, rewiring the kitchen £1500.", "Fit door £100. Paint wall £300. Cancel the door, and tiled the bathroom £400.",
    "Fit door £100. Paint wall £300. Cancel the door, and, um, new boiler £2000.", "Fit door £100. Paint wall £300. Cancel the door then tiled the bathroom £400.",
    "Fit the door £100, dont forget the handle, and a new lock for £40.", "Take out the window £200, scrap the old frame, a new sill for £60."];
  it.each(names.flatMap(name => forms.map(text => [name, text] as const)))("%s accounts for every amount: %s", (name, text) => {
    expect(amountAccounting(readers[name](text), text).issues).toEqual([]);
  });
});

// Desktop review 7311053973 on 1985db9ca (P1 forms; fixed by round 10): "new …" after "and"/"then" and an ordinary
// "scrap" never hold a priced item inside a cancellation.
describe("RT-FIX-19 round 10: desktop review 7311053973 forms", () => {
  const forms = [["Fit door £100. Cancel the door and new boiler £2000.", 200000], ["Fit door £100. Cancel the door then new boiler £2000.", 200000],
    ["Remove scrap metal and new boiler £2000.", 200000]] as const;
  it.each(names.flatMap(name => forms.map(([text, pence]) => [name, text, pence] as const)))("%s keeps the boiler: %s", (name, text, pence) => {
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toContain(pence);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
});
