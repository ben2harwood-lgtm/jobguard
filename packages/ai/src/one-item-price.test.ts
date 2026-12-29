// ONE-ITEM (Ben 23 Dec): one item and one clear price becomes one priced line, blocked until the builder confirms.
import { describe, expect, it } from "vitest";
import { bareAmountAsk, bareAmountConfirmation, confirmsBareAmount, unconfirmedBareRows } from "@jobguard/core";
import { extractCaptureFixture } from "./capture.js";
import { oneItemPrice, withOneItemPrice } from "./one-item-price.js";

const SOURCE = "00000000-0000-4000-8000-000000000001";
const read = (text: string) => extractCaptureFixture(SOURCE, text, "one-item");
const which = /Which work is this price for\?/u;

describe("ONE-ITEM: one item and one clear price", () => {
  for (const [text, description, pence] of [
    ["Skip hire £280.", "Skip hire", 28000],
    ["Labour £500.", "Labour", 50000],
    ["£280 for skip hire.", "skip hire", 28000],
    ["Waste removal £200.", "Waste removal", 20000],
    ["Gas £90", "Gas", 9000],
    ["Glass £90", "Glass", 9000],
    ["Skip hire, £1,200", "Skip hire", 120000],
    ["Skip hire 280 pounds", "Skip hire", 28000],
    ["  Skip hire for 280 quid.  ", "Skip hire", 28000],
  ] as const) {
    it(`“${text.trim()}” is one line at the said price, blocked until confirmed`, async () => {
      const proposal = await read(text);
      expect(proposal.lines).toHaveLength(1);
      const line = proposal.lines[0]!;
      expect(line.description.value).toBe(description);
      expect(line.unitPricePence.value).toBe(pence);
      expect(line.quantity.value).toBe("1");
      // Every citation points at the builder's own words.
      const cite = (cell: { provenance: { kind: string; span?: unknown } }) => {
        const span = cell.provenance.span as { start: number; end: number };
        return text.slice(span.start, span.end);
      };
      expect(cite(line.description)).toBe(description);
      expect(cite(line.unitPricePence)).toMatch(/^(?:£\s?[\d,]+|[\d,]+\s?(?:pounds|quid))$/u);
      // One question, the confirm the review screen and the server already understand.
      expect(proposal.questions).toHaveLength(1);
      const asked = bareAmountAsk(proposal.questions[0]!.question.value);
      expect(asked).toEqual({ pence, description });
      // Blocked until the builder presses the confirm: no typed reply is a yes.
      const row = { scopeItemId: "r1", description, unitPricePence: pence, disposition: "accepted" };
      const proposed = [{ scopeItemId: "r1", description, unitPricePence: pence }];
      const ask = (answer: string | null, disposition: string, confirmedBy?: string) => [{ question: proposal.questions[0]!.question.value, answer, disposition, confirmedBy }];
      expect(unconfirmedBareRows([row], ask("yes", "answered"), proposed)).toEqual([row]);
      expect(unconfirmedBareRows([row], ask(`£${pence / 100}`, "answered"), proposed)).toEqual([row]);
      expect(confirmsBareAmount("yes", pence)).toBe(false);
      // Since CW-02 LATER (b) on v2/main, typing the button's exact words is not a press either; only the button clears it.
      expect(unconfirmedBareRows([row], ask(bareAmountConfirmation(pence), "answered"), proposed)).toEqual([row]);
      expect(unconfirmedBareRows([row], ask(bareAmountConfirmation(pence), "answered", "button"), proposed)).toEqual([]);
    });
  }

  for (const text of [
    "Skip hire £280. Labour £500.", // two figures
    "about £280 for the skip",
    "3 skips at £280",
    "skip hire £280 including VAT",
    "deposit £280",
    "Skip hire £280 per day",
    "Skip hire £280 a week",
    "Two skips £280",
    "Skip hire £280 to £300",
    "Skip hire roughly £280",
    "Skip hire allowance £280",
    "Provisional sum £280",
    "Skip hire £280, sorry make that £300",
    "Skip hire, sorry, £280",
    "Total £280",
    "The job £280",
    "Skip hire and labour £280",
    "Skip hire for bedroom 2 £280",
    "Skip hire in 2025 £280",
    "Skip hire £280.50",
    "Skip hire £280 each",
    "Skip hire up to £280",
    "Skip hire from £280",
    "£280",
    "Paid £280 for skip hire",
    "Skip hire? £280",
    "Skip hire\n£280",
    "Contingency £500",
    "Retention £280",
    "Minus £50",
    "Saving £50",
    "Money back £50",
    "Tax £50",
    "Day £280",
    "Final invoice £500",
    "Skip or grab lorry £300",
    "Subtotal £280",
    "No skip hire £280",
    "Skip hire without labour £280",
    "Radiators £90",
    "Batteries £90",
    "£280 for the week",
    "The day £250",
    "Skip hire an hour £50",
    "Retention £500",
    "Remaining balance £500",
    // Outside review (P1): a negative amount never becomes a positive price.
    "Skip hire -£280",
    "Skip hire -£280.",
    "Skip hire −£280",
    "Skip hire –£280",
    "Skip hire —£280",
    "Skip hire, -£280",
    "Skip hire: -£280",
    "Skip hire for -£280",
    "Skip hire -280 pounds",
    "Skip hire -1,200 quid",
    // Repair round 2: a word that makes the amount negative, money back or a reduction never becomes a positive price.
    "Skip hire negative £280",
    "Negative £280",
    "Skip hire deduct £280",
    "Skip hire deduction £280",
    "Skip hire subtracted £280",
    "Skip hire refunded £280",
    "Skip hire reimbursed £280",
    "Skip hire credited £280",
    "Skip hire rebated £280",
    "Skip hire overpaid £280",
    "Skip hire take away £280",
    "Skip hire owed £280",
    "Skip hire discounted £280",
    "£280 for skip hire refunded",
    // Codex BD1 P2: plurals ending -as ask whether the figure is each or for all.
    "Sofas £500",
    "Fascias £280",
  ]) {
    it(`“${text.replace(/\n/gu, "\\n")}” keeps asking as before`, async () => {
      expect(oneItemPrice(text)).toBeNull();
      const proposal = await read(text);
      expect(proposal.questions.some(item => /for one item\. Is that £/u.test(item.question.value))).toBe(false);
    });
  }

  // Outside review (Y8b): a spaced sign before the figure, and the reduction nouns, are negative amounts too. For every
  // negative wording the final proposal (not only this step) must hold no positive price.
  for (const text of [
    "Skip hire - £280",
    "Skip hire - £280.",
    "Skip hire − £280",
    "Skip hire – £280",
    "Skip hire — £280",
    "Skip hire ‑ 280 pounds",
    "Skip hire -  1,200 quid",
    "Skip hire, - £280",
    "Skip hire reduction £280",
    "Skip hire reductions £280",
    "Skip hire reduce £280",
    "Skip hire reducing £280",
    "Skip hire subtraction £280",
    "Skip hire subtractions £280",
    "Skip hire -£280",
    "Skip hire −£280",
    "Skip hire negative £280",
    "Skip hire deduction £280",
    "Skip hire refunded £280",
    "Skip hire credited £280",
    "Skip hire discounted £280",
    "£280 for skip hire refunded",
    // Codex BD1: hyphens and runs of spaces inside a reduction phrase.
    "Skip hire take-away £280",
    "Skip hire take  away £280",
    "Skip hire take‑away £280",
    "Skip hire give-back £280",
    "Skip hire money  back £280",
    "Skip hire cash-back £280",
  ]) {
    it(`“${text}” never ends as a positive price anywhere in the proposal`, async () => {
      expect(oneItemPrice(text)).toBeNull();
      const proposal = await read(text);
      expect(proposal.lines.filter(line => typeof line.unitPricePence.value === "number" && line.unitPricePence.value > 0)).toEqual([]);
      expect(proposal.questions.some(item => /for one item\. Is that £/u.test(item.question.value))).toBe(false);
    });
  }

  it("the demo items still ask today's question when two are said together", async () => {
    const proposal = await read("Skip hire £280. Labour £500.");
    expect(proposal.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    expect(proposal.questions.filter(item => which.test(item.question.value))).toHaveLength(2);
  });

  it("a recording the transcriber was unsure of is left as today's reader made it", async () => {
    const text = "Skip hire £280.";
    const proposal = await extractCaptureFixture(SOURCE, text, "one-item", { unsure: [{ start: 10, end: 14 }] });
    expect(proposal.questions.some(item => /for one item\. Is that £/u.test(item.question.value))).toBe(false);
    expect(proposal.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });

  it("an item today's reader already prices is left exactly as it was", async () => {
    const proposal = await read("Tile the splashback £350.");
    expect(proposal.lines).toHaveLength(1);
    expect(proposal.lines[0]!.unitPricePence.value).toBe(35000);
    expect(proposal.questions.map(item => item.question.value)).toEqual(["Confirm disposal and waste allowance"]);
  });

  // Codex BD1 P2: the rule applies only when the reader itself asked where this figure goes.
  describe("the reader's questions", () => {
    const text = "Skip hire £280.";
    const withQuestions = async (questions: string[]) => {
      const proposal = await read(text);
      const base = { ...proposal, lines: proposal.lines.map(line => ({ ...line, unitPricePence: { value: null, provenance: { kind: "inferred" as const, note: "test" } } })) };
      return withOneItemPrice(text, { ...base, questions: questions.map(value => ({ question: { value, provenance: { kind: "inferred" as const, note: "test" } } })) } as never);
    };
    const priced = (proposal: { lines: { unitPricePence: { value: number | null } }[] }) => proposal.lines[0]!.unitPricePence.value;
    it("no questions: left as it was", async () => { expect(priced(await withQuestions([]))).toBeNull(); });
    it("only the split prompt: left as it was", async () => {
      expect(priced(await withQuestions(["Check this line. Use Split to make separate work items if needed."]))).toBeNull();
    });
    it("an unrelated question: left as it was", async () => {
      expect(priced(await withQuestions(["You said “£280”. Which work is this price for?", "Confirm disposal and waste allowance"]))).toBeNull();
    });
    it("the figure's own question: priced at £280 to confirm", async () => {
      expect(priced(await withQuestions(["You said “£280”. Which work is this price for?"]))).toBe(28000);
    });
  });
});
