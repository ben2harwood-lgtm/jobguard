import { describe, expect, it } from "vitest";
import { amounts, parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { fieldPriceRecap } from "../field-price-recap.js";

const source = "00000000-0000-4000-8000-000000000001";

describe("named prices in field dictation", () => {
  it("binds the stated price to the named work and asks only for the separately unpriced job", () => {
    const text = "Leicester callout: fit the roller shutter limit switch and tighten the bottom guide. Limit switch costs seventy-six pounds, guide tightening is unpriced. Anita is reading part number LS-17 as L S seventy, and the radio says shutter motor, but I mean roller shutter limit switch. I need to sign the permit before noon.";
    const work = ["fit the roller shutter limit switch", "tighten the bottom guide"];
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      expect(result.lines.map(line => line.description.value)).toEqual(work);
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([7600, null]);
      const price = result.lines[0]?.unitPricePence.provenance;
      expect(price?.kind === "extracted" && text.slice(price.span.start, price.span.end)).toEqual("seventy-six pounds");
      const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
      expect(questions.filter(question => /^Confirm price:/u.test(question))).toEqual([`Confirm price: ${work[1]}`]);
      expect(questions.some(question => question.includes("Anita is reading part number LS-17 as L S seventy"))).toBe(true);
      expect(questions.some(question => question.includes("sign the permit before noon"))).toBe(true);
    }
  });

  it("preserves two separately priced work rows, including an item code in its name", () => {
    const text = "At the Watford office, install the CAT six patch lead and replace the cracked faceplate. Patch lead is £7.45; faceplate £2.80. Jo says desk twenty-eight, while the voice note sounds like desk eighty; I am also dictating CAT six, not CAT sick, over the drilling. Send the invoice to Niamh.";
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      expect(result.lines.map(line => line.description.value)).toEqual(["install the CAT six patch lead", "replace the cracked faceplate"]);
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([745, 280]);
      expect(result.lines[0]?.quantity.value).not.toBe("6");
      const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
      expect(questions.some(question => question.includes("CAT six, not CAT sick"))).toBe(true);
    }
  });

  it.each([
    "Latch £90 each; lock £125.",
    "Latch £90; lock £125 including VAT.",
    "Latch £90; lock £125. Jo says the latch isn't included.",
    "Latch £90; lock £125. Jo says no latch.",
    "Latch £90; lock £125. Jo says reception is open, and replace the handle.",
    "Latch £90; lock £125. Jo says reception is open. Fit the new handle.",
  ])("defers when a qualifier or further work could change the interpretation: %s", recap => {
    expect(fieldPriceRecap(`At the office, fit the latch and replace the lock. ${recap}`, amounts)).toBeNull();
  });

  it.each(["twelve latches", "a pair of latches", "one hundred latches"])(
    "does not infer a line total for multiple counted items: %s", count => {
      expect(fieldPriceRecap(`At the office, fit ${count} and replace the lock. Latches £9; lock £25. Jo says reception is open.`, amounts)).toBeNull();
    },
  );

  it.each([
    "I need to replace the handle too.",
    "I have to repair the hinge as well.",
    "Jo says to fit the new handle.",
    "Jo says we will drill another hole.",
    "Jo says the lock is excluded.",
    "Jo says the lock got cancelled.",
    "Jo says hold off on the lock.",
    "Jo says the lock is still pending.",
    "Jo says the lock is next Monday only.",
    "There is noise and I hear add a gate.",
    "Jo says the total is 215.",
    "Jo says the handle replacement is 40.",
    "Jo says the handle replacement 40.",
  ])("keeps a trailing scope or price change available to the ordinary reader: %s", tail => {
    const text = `At the office, fit the latch and replace the lock. Latch £90; lock £125. ${tail}`;
    expect(fieldPriceRecap(text, amounts)).toBeNull();
  });

  it.each(["the first two latches", "the next three latches", "a brace of latches", "a set of latches"])(
    "keeps an amount on a qualified count open: %s", scope => {
      const text = `At the office, fit ${scope} and replace the lock. Latches £90; lock £125. Jo says reception is open.`;
      expect(fieldPriceRecap(text, amounts)).toBeNull();
    },
  );

  it("asks both readers to confirm a separately dictated bare figure", () => {
    const text = "At the office, fit the latch and replace the lock. Latch £90; lock £125. Jo says the handle replacement is 40.";
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
      expect(questions.some(question => question.includes("40") && question.includes("handle replacement") && /price/iu.test(question))).toBe(true);
      expect(result.lines.every(line => line.unitPricePence.value !== 4000)).toBe(true);
    }
  });

  it.each(["Jo says the lock is excluded.", "Jo says the lock got cancelled."])(
    "holds the named lock amount while keeping the latch price: %s", withdrawal => {
      const text = `At the office, fit the latch and replace the lock. Latch £90; lock £125. ${withdrawal}`;
      for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
        expect(result.lines.flatMap(line => line.unitPricePence.value ?? [])).toEqual([9000]);
        const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
        expect(questions.some(question => question.includes("Confirm withdrawal") && question.includes(withdrawal.slice(0, -1))
          && question.includes("replace the lock") && question.includes("lock £125"))).toBe(true);
      }
    },
  );

  it.each(["Jo says the delivery got cancelled.", "Jo says the lock isn't excluded."])(
    "keeps both prices when the withdrawal is unrelated or negated: %s", aside => {
      const text = `At the office, fit the latch and replace the lock. Latch £90; lock £125. ${aside}`;
      for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
        expect(result.lines.flatMap(line => line.unitPricePence.value ?? [])).toEqual([9000, 12500]);
        const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
        expect(questions.some(question => question.includes("Confirm withdrawal"))).toBe(false);
      }
    },
  );

  it.each([
    ["Jo says we are doing the lock only if Frank approves.", "Confirm approval"],
    ["Jo says the lock is subject to approval.", "Confirm approval"],
    ["Jo says reception is open. Do not replace the lock.", "Confirm withdrawal"],
  ])("holds only the named price after an approval condition or exclusion: %s", (aside, questionLabel) => {
    const text = `At the office, fit the latch and replace the lock. Latch £90; lock £125. ${aside}`;
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      expect(result.lines.flatMap(line => line.unitPricePence.value ?? [])).toEqual([9000]);
      const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
      expect(questions.some(question => question.includes(questionLabel) && question.includes("replace the lock")
        && question.includes("lock £125") && question.includes(aside.split(". ").at(-1)!.slice(0, -1)))).toBe(true);
    }
  });

  it.each([
    "Do not repair the lock.",
    "Do not replace the handle.",
    "Jo says the lock is not subject to approval.",
    "Jo says the lock is subject to wear.",
    "Jo says we are doing the handle only if Frank approves.",
    "Jo says we are doing the lock even if Frank approves.",
    "Jo says if Frank approves we will inspect the handle.",
  ])("leaves amounts intact when the action, subject or approval condition does not apply: %s", aside => {
    const text = `At the office, fit the latch and replace the lock. Latch £90; lock £125. ${aside}`;
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      expect(result.lines.flatMap(line => line.unitPricePence.value ?? [])).toEqual([9000, 12500]);
      const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
      expect(questions.some(question => /Confirm (?:approval|withdrawal) for/u.test(question))).toBe(false);
    }
  });

  it("keeps a separate actual charge with the same figure", () => {
    const text = "At the office, fit the latch and replace the lock. Latch £90; lock £125. Fit the shelf for £125. Jo says the lock got cancelled.";
    const shelfPriceAt = text.lastIndexOf("£125");
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      const priced = result.lines.filter(line => line.unitPricePence.value !== null);
      expect(priced.map(line => line.unitPricePence.value)).toEqual([9000, 12500]);
      const shelf = priced.find(line => line.description.value.includes("shelf"));
      const price = shelf?.unitPricePence.provenance;
      expect(price?.kind === "extracted" && price.span.start).toBe(shelfPriceAt);
    }
  });

  it("keeps a partial labour charge open and preserves the original stated scope", () => {
    const text = "At the office, fit the latch and replace the lock. Latch £90; lock labour £125. Jo says reception is open.";
    for (const result of [parseCaptureFixture(source, text), readSpokenJob(source, text)]) {
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([9000, null]);
      const questions = result.questions.map(question => "question" in question ? question.question.value : question.text);
      expect(questions.some(question => question.includes("lock labour £125") && question.includes("replace the lock"))).toBe(true);
    }
  });
});
