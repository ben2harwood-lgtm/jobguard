import { describe, expect, it } from "vitest";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";
import { retainedScheduledWork, documentRevision } from "../capture-fixture-parser.js";
import { readers, questionsOf, withoutPunctuation } from "./no-punctuation.js";

const revisions = [
  "The quote for the shed roof was £1,280; sorry, I read the figure wrong, it is £1,180 for the shed roof.",
  "For the boiler service I said £195, but that was last year's figure. The current boiler service price is £225.",
  "The flat-roof repair was £2,450, but I have to correct that to £2,650 after checking the materials. Current price £2,650.",
  "The new consumer unit is £720 supply and fit—no, the current price is £695 supply and fit. Use £695.",
  "I said £1,050 for the bathroom refit, but that excluded the waste disposal. Correct total for the bathroom refit is £1,125.",
  "The first figure for the kitchen cabinets was £5,600—hang on, the delivery note says £5,950. Use £5,950 for the kitchen cabinets.",
  "For the wall removal I started with £1,400, then lost my place. The corrected wall-removal price is £1,275.",
  "I said the porch roof was £2,090, then got interrupted. Checking it now, the correct price is £2,190.",
  "The roof finish is either slate at £4,600 or concrete tile at £3,100. Go ahead with concrete tile at £3,100.",
  "For the garden wall, render is £1,100 and brick facing is £1,650. We have chosen render at £1,100.",
  "The bedroom carpet is £590 for standard underlay or £760 for premium underlay. Choose standard at £590.",
  "We can install a pine staircase for £2,800 or oak for £4,900. I have decided on pine, £2,800, not oak.",
  "The porch can be painted for £480 or stained for £620. After thinking it over, paint is chosen at £480; staining is out.",
  "The garage floor is fifteen square metres at £70 per square metre. No, it is sixteen square metres; the garage floor total is sixteen times £70.",
  "The bathroom paint is two rooms at £175 each. Sorry, just one room needs doing; keep the £175 price for that room.",
  "The skip hire—sorry, someone called—was £310, actually £285 for the seven-day hire. Record £285.",
  "The extractor fan is—sorry, the phone rang—£165 supplied and fitted, not £156. Use £165.",
];

describe("conversation correction scope", () => {
  it("rejects a provider keeping a superseded price without a short correction cue", () => {
    const text = "For the boiler service I said £195, but that was last year's figure. The current boiler service price is £225.";
    const { timeline: _timeline, ...output } = readSpokenJob("00000000-0000-4000-8000-000000000001", text);
    output.lines[0]!.unitPricePence.value = 19500;
    const checked = checkSpokenNumbers(output, text);
    expect(checked.lines[0]!.unitPricePence.value).toBeNull();
    expect(checked.questions.some(question => /correction/iu.test(question.text))).toBe(true);
  });
  for (const [name, read] of Object.entries(readers)) {
    it(`SQ-30 ${name} keeps the work after a mid-quote correction separate`, () => {
      const output = read("Replace the radiator, £180. Sorry, make that £200. Bleed the system, sixty pounds.");
      expect(output.lines).toHaveLength(2);
      expect(output.lines[0]!.description.value).toContain("Replace the radiator");
      expect(output.lines[0]!.unitPricePence.value).toBeNull();
      expect(output.lines[1]!.description.value).toBe("Bleed the system");
      expect(output.lines[1]!.unitPricePence.value).toBe(6000);
      const correction = questionsOf(output).find(question => question.includes("Sorry, make that £200"));
      expect(correction).toBeDefined();
      expect(correction).not.toContain("Bleed");
    });
    it(`SQ-30 ${name} keeps a bleed valve qualifier with the correction`, () => {
      const output = read("Replace the radiator, £180. Sorry, make that £200. Bleed valve included.");
      expect(output.lines).toHaveLength(1);
      expect(output.lines[0]!.unitPricePence.value).toBeNull();
      expect(questionsOf(output).some(question => question.includes("£200. Bleed valve included"))).toBe(true);
    });
    it.each(revisions)(`${name} keeps revised scope open with its correction question: %s`, text => {
      const output = read(text);
      expect(output.lines.length).toBeGreaterThan(0);
      expect(output.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(questionsOf(output).some(question => /correction/iu.test(question))).toBe(true);
      expect(output.lines.every(line => line.quantity.value === null)).toBe(true);
    });
    it(`${name} preserves independent work and its distinct price`, () => {
      const text = "Paint the hall £210. Fit the architraves £160. Sorry, make that £180 for the architraves.";
      const output = read(text);
      expect(output.lines.some(line => /hall/iu.test(line.description.value) && line.unitPricePence.value === 21000)).toBe(true);
      expect(output.lines.filter(line => /architraves/iu.test(line.description.value)).every(line => line.unitPricePence.value === null)).toBe(true);
    });
    it(`${name} preserves different rooms even when their surface words overlap`, () => {
      const output = read("Paint the hall walls £210. Paint the kitchen walls £160. Sorry, make that £180 for the kitchen walls.");
      expect(documentRevision("Paint the hall walls £210. Paint the kitchen walls £160. Sorry, make that £180 for the kitchen walls.")).toBeNull();
      expect(output.lines.some(line => /hall/iu.test(line.description.value))).toBe(true);
      expect(questionsOf(output).some(question => /kitchen walls/iu.test(question))).toBe(true);
    });
    it(`${name} preserves an independent instruction after a noun-led price`, () => {
      const output = read("The boiler service was £195. Fit the mirror £75. The current boiler service price is £225.");
      expect(output.lines.some(line => /mirror/iu.test(line.description.value) && line.unitPricePence.value === 7500)).toBe(true);
    });
    it(`${name} opens an explicitly corrected noun-led count and preserves the gate price`, () => {
      const output = read("The quote includes two fence posts at £75 each and one gate at £410. Sorry, make that three posts; the gate stays £410.");
      expect(output.lines.some(line => /gate/iu.test(line.description.value) && line.unitPricePence.value === 41000)
        || questionsOf(output).some(question => /gate stays £410/iu.test(question))).toBe(true);
      expect(output.lines.filter(line => /posts/iu.test(line.description.value)).every(line => line.quantity.value === null && line.unitPricePence.value === null)).toBe(true);
    });
    it(`${name} preserves the gate before an unpunctuated correction to the posts`, () => {
      const output = read("the quote includes two fence posts at £75 each and one gate at £410 sorry make that three posts the gate stays £410");
      expect(output.lines.some(line => /gate/iu.test(line.description.value)) || questionsOf(output).some(question => /gate stays £410/iu.test(question))).toBe(true);
    });
    it.each([
      ["Paint the hall £210. Fit the architraves £160.", [21000, 16000]],
      ["Fit three sockets at £85 each and two switches at £40 each.", [8500, 4000]],
      ["Paint the hall £210. Fit the architraves £160. Forget the architraves", [21000]],
    ] as const)(`${name} retains ordinary prices and withdrawal compatibility: %s`, (text, expected) => {
      const output = read(text);
      expect(output.lines.flatMap(line => line.unitPricePence.value === null ? [] : [line.unitPricePence.value])).toEqual(expected);
    });
  }
});


describe("retained scheduled jobs", () => {
  it.each([
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled. The skip hire is £275.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, but the skip hire is £275.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, with a cancellation fee £320.",
    "Hold the driveway sealing for a fortnight; do not remove the fence repair from the quote. It is £610.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at £275 gross.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at £275 paid deposit.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at £275 per visit.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at £275 next month only.",
  ])("rejects an uncorroborated scheduled-price binding: %s", text => {
    expect(retainedScheduledWork(text)).toBeNull();
  });
  it.each([
    "We will defer the conservatory cleaning and fit the gate until Friday. It is deferred, not cancelled, at £275.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at about £275.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at £275 per hour.",
    "We will defer the conservatory cleaning until Friday. It is deferred, not cancelled, at £275. Fit the gate £160.",
  ])("does not bind a conditional rate or multiple work scopes: %s", text => {
    expect(retainedScheduledWork(text)).toBeNull();
  });
  for (const [name, read] of Object.entries(readers)) {
    it.each([
      ["We will defer the conservatory cleaning until after the builders leave. It is deferred, not cancelled, at £275.", "conservatory cleaning", 27500],
      ["Hold the driveway sealing for a fortnight while it dries out; do not remove driveway sealing from the quote. It is £610.", "driveway sealing", 61000],
      ["The skirting-board repair is to be done later, once the flooring is down. It is postponed, not withdrawn, and costs £320.", "skirting-board repair", 32000],
    ] as const)(`${name} retains the confirmed job and exact unchanged price: %s`, (text, work, price) => {
      const output = read(text);
      expect(output.lines.some(line => line.description.value.toLowerCase().includes(work) && line.unitPricePence.value === price)).toBe(true);
      expect(questionsOf(output).some(question => /timing/iu.test(question))).toBe(true);
    });
    it(`${name} preserves independent work alongside an actual postponement`, () => {
      const output = read("Paint the hall £210. Fit the gate £160. Postpone the gate until Friday, keep it on the quote.");
      expect(output.lines.some(line => /hall/iu.test(line.description.value) && line.unitPricePence.value === 21000)).toBe(true);
    });
  }
});


describe("established independent work boundaries", () => {
  for (const [name, read] of Object.entries(readers)) {
    it.each([
      "Reseal the bath £95 and fix the gate £45. We have chosen brushed steel for the fittings.",
      "Reseal the bath £95. Fix the lock £45. Current price £42 for the lock.",
      "Renew the felt £95. Restore the mirror £45. Sorry, the audio cut out.",
      "Paint the walls £400. Make that opening wider for £300.",
    ])(`${name} leaves independent clauses with the existing resolver: %s`, text => {
      expect(documentRevision(text)).toBeNull();
      const output = read(text);
      expect(output.lines.length).toBeGreaterThanOrEqual(name === "capture" && text.startsWith("Renew") ? 1 : 2);
      if (text.startsWith("Reseal")) expect(output.lines.some(line => /bath/iu.test(line.description.value) && line.unitPricePence.value === 9500)).toBe(true);
    });
  }
});


describe("post-evaluation corroborated scope restatements", () => {
  const cases = [
    "The French doors were £1,900 supply only—sorry, that needs fitting too. French doors supply and fit are £2,250.",
    "The plaster repair is four square metres at £55 per square metre. I rechecked it: five square metres, same £55 rate.",
  ];
  for (const [name, read] of Object.entries(readers)) {
    it.each([...cases, ...cases.map(withoutPunctuation)])(`${name} holds superseded supply and measure charges: %s`, text => {
      const output = read(text);
      expect(output.lines.length).toBe(1);
      expect(output.lines[0]!.unitPricePence.value).toBeNull();
      expect(output.lines[0]!.quantity.value).toBeNull();
      expect(questionsOf(output).some(question => /correction/iu.test(question))).toBe(true);
    });
    it(`${name} preserves separately priced doors and a fitting job`, () => {
      const text = "Fit the French doors £1900. Fit the gate £2250.";
      const output = read(text);
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([190000, 225000]);
    });
  }
  it.each([
    "The French doors were £1,900 supply only—sorry, that needs fitting too. Garage doors supply and fit are £2,250.",
    "The plaster repair is four square metres at £55 per square metre. I rechecked it: five square metres, same £65 rate.",
    "The plaster repair is four square metres at £55 per square metre. I rechecked it: five square metres, same £55 rate. Fit a gate £200.",
  ])("does not collapse unmatched scope or unrelated work: %s", text => {
    expect(documentRevision(text)).toBeNull();
  });
});


describe("targeted current prices and ambiguous retained pronouns", () => {
  for (const [name, read] of Object.entries(readers)) {
    it.each([
      "Renew the lock £45. Reseal the bath £95. No, the lock is £42. Current price is £42.",
      "Reseal the bath £95. Fix the lock £45. Current price £42 for the lock.",
    ])(`${name} opens the superseded lock price while retaining the bath: %s`, text => {
      const output = read(text);
      expect(output.lines.some(line => /bath/iu.test(line.description.value) && line.unitPricePence.value === 9500)).toBe(true);
      expect(output.lines.some(line => /lock/iu.test(line.description.value))).toBe(true);
      expect(output.lines.some(line => line.unitPricePence.value === 4500)).toBe(false);
      expect(questionsOf(output).some(question => /lock/iu.test(question))).toBe(true);
    });
    it(`${name} holds a pronoun price shared by two differently named retained scopes`, () => {
      const text = "Hold the driveway sealing until next week; do not remove the fence repair from the quote. It is £610.";
      const output = read(text);
      expect(output.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(questionsOf(output).some(question => /driveway sealing/iu.test(question) && /fence repair/iu.test(question))).toBe(true);
    });
    it(`${name} keeps payment evidence out of the current work charge`, () => {
      const output = read("Fix the lock £45 already paid. Reseal the bath £95. Current price £42 for the lock.");
      expect(output.lines.some(line => line.unitPricePence.value === 4500)).toBe(false);
      expect(output.lines.some(line => /bath/iu.test(line.description.value) && line.unitPricePence.value === 9500)).toBe(true);
      expect(questionsOf(output).some(question => /paid|payment|deposit/iu.test(question))).toBe(true);
    });
    it(`${name} keeps an ordinary lock and bath quote distinct`, () => {
      const output = read("Fix the lock £45. Reseal the bath £95.");
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([4500, 9500]);
    });
  }
});


describe("explicit accepted and corrected named quotations", () => {
  for (const [name, read] of Object.entries(readers)) {
    it.each([
      "Paint the wall £190. Fit the gate £240. The corrected quote for the gate reads £250.",
      "Paint the wall £190. The gate repair is £240. Use the current gate repair price of £250.",
    ])(`${name} holds the superseded named gate quotation and preserves wall money: %s`, text => {
      const output = read(text);
      expect(output.lines.some(line => /wall/iu.test(line.description.value) && line.unitPricePence.value === 19000)).toBe(true);
      expect(output.lines.some(line => /gate/iu.test(line.description.value))).toBe(true);
      expect(output.lines.some(line => line.unitPricePence.value === 24000)).toBe(false);
      expect(questionsOf(output).some(question => /gate/iu.test(question))).toBe(true);
    });
    it(`${name} opens a first quotation superseded by the accepted reduced scope`, () => {
      const text = "The first quote for the front path was £840. They revised it to £780 after removing the edging, and that's the version I accepted.";
      const output = read(text);
      expect(output.lines.some(line => /front path/iu.test(line.description.value))).toBe(true);
      expect(output.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(questionsOf(output).some(question => /revised/iu.test(question))).toBe(true);
    });
    it(`${name} preserves a clean independent wall and gate quotation`, () => {
      const output = read("Paint the wall £190. Fit the gate £240.");
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([19000, 24000]);
    });
  }
  it("does not collapse an independent price preceding the accepted quotation", () => {
    expect(documentRevision("Fit the gate £240. The first quote for the front path was £840. They revised it to £780 after removing the edging, and that's the version I accepted.")).toBeNull();
  });
});
