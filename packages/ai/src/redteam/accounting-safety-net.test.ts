import { describe, expect, it } from "vitest";
import { amountAccounting } from "./amount-accounting.js";
import { questionsOf, readers } from "./no-punctuation.js";

// Accounting safety net (coordinator, 1 Dec 12:35, under Ben's full autonomy): every spoken amount ends up on exactly
// one line or in a question of its own, and a priced line named again after a withdrawal verb is asked about.
// The forms are pre-reviews 7311344930 (#1156) and 7311345362 (#1140).
const names = Object.keys(readers) as (keyof typeof readers)[];
const run = (name: keyof typeof readers, text: string) => { const output = readers[name](text); return { output, asked: questionsOf(output) }; };

describe("accounting safety net", () => {
  it.each(names.flatMap(name => ["Paint the kitchen walls £300. Fit the front door £100. Cancel the door, the new boiler £2000.",
    "Paint the kitchen walls £300. Fit the front door £100. Cancel the door, a new boiler for £2000."].map(text => [name, text] as const)))(
    "%s: an amount said inside a cancellation gets its own question: %s", (name, text) => {
      const { output, asked } = run(name, text);
      expect(asked.some(question => /^You said “£2000”.*Which work is this price for\?/u.test(question))).toBe(true);
      expect(amountAccounting(output, text).issues).toEqual([]);
    });
  it.each(names.flatMap(name => ["Rewire the kitchen £3000. Customer gave you £500.", "Rewire the kitchen £3000. She sent across £500.",
    "Rewire the kitchen £3000. Customer gave them £400.", "Rewire the kitchen £3000. They have given you 500 quid.",
    "Rewire the kitchen £3000. Customer handed him £50."].map(text => [name, text] as const)))("%s: money given to someone is never a charged line: %s", (name, text) => {
    const { output } = run(name, text);
    // Never charged: the only price a line may keep is the rewiring's (capture asks about the whole run instead).
    expect(output.lines.every(line => line.unitPricePence.value === null || line.unitPricePence.value === 300000)).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(names.flatMap(name => ["Cancel the door and roof, fit a fence £500.", "Cancel the door and roof then fit a fence £500.",
    "Cancel door and the roof then fit a fence £500.", "Cancel the door, roof, then fit a fence £500.", "Also cancel the door and the roof, fit a fence £500.",
    "Oh and cancel the door and the roof, fit a fence £500.", "Then cancel the door and the roof, fit a fence £500.", "Customer said cancel the door and the roof, fit a fence £500.",
    "We will scrap the door and the roof, fit a fence £500.", "Can you cancel the door and the roof, fit a fence £500."]
    .map(tail => [name, `Fit door £100. Fit roof £200. Paint wall £300. ${tail}`] as const)))("%s: a cancelled roof is never kept without a question: %s", (name, text) => {
    const { output, asked } = run(name, text);
    const roof = output.lines.find(line => /roof/iu.test(line.description.value) && !/cancel/iu.test(line.description.value))!;
    expect(roof.unitPricePence.value === null || asked.some(question => /roof/iu.test(question))).toBe(true);
    expect(output.lines.some(line => line.unitPricePence.value === 50000)).toBe(true);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  it.each(["Fit spotlights, 6 per room, £30.", "Fit spotlights, 2 per room for £60.", "Fit spotlights, 2 each bedroom, £45.", "Fit spotlights, 3 each side for £240.",
    "Fit spotlights, 4 apiece, £25."])("reader: a per-room count before a line price asks: %s", text => {
    expect(questionsOf(readers.reader(text)).some(question => /may be a count or part of the price/u.test(question))).toBe(true);
  });
  it("ordinary withdrawals of work never said earlier ask nothing new", () => {
    expect(questionsOf(readers.reader("Clear the scrap from the yard, new gate £200.")).some(question => /Is this work cancelled/u.test(question))).toBe(false);
    expect(questionsOf(readers.reader("Fit door £100. Don't forget the door handle £20.")).some(question => /Is this work cancelled/u.test(question))).toBe(false);
  });
});

// Pre-review 7311619670: the net is position-independent; words after the amount never hide it inside the cancellation.
describe("accounting safety net: amounts mid-cancellation", () => {
  it.each(names.flatMap(name => ["Paint the kitchen walls £300. Fit the front door £100. Cancel the door, the new boiler £2000 and the flue.",
    "Paint the kitchen walls £300. Fit the front door £100. Cancel the door, a new boiler for £2000 fitted.",
    "Paint the kitchen walls £300. Fit the front door £100. Cancel the door, the new boiler £2000 please."].map(text => [name, text] as const)))(
    "%s: %s", (name, text) => {
      const { output, asked } = run(name, text);
      expect(output.lines.some(line => line.unitPricePence.value === 200000) || asked.some(question => /^You said “£2000”.*Which work is this price for\?/u.test(question))).toBe(true);
      expect(amountAccounting(output, text).issues).toEqual([]);
    });
});
