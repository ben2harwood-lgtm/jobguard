import { describe, expect, it } from "vitest";
import { calculateNetLine, money, parseQuantity, type JobRecordProposal } from "@jobguard/core";
import { extractCaptureFixture } from "./capture.js";
import { CrossCheckCallError, type CrossCheckModel, type CrossCheckSwitch } from "./spoken-cross-check.js";
import { aiReadProposal, aiReadPrompt, aiReadQuestion, runAiRead, saidBare, type AiReadAnswer } from "./spoken-ai-read.js";
import { bareAmountAsk, unconfirmedBareRows } from "@jobguard/core";
import { findSaid, narrowSaid, spokenCount, spokenFigurePence } from "./spoken-figure.js";

const ID = "6f1f0c38-4f6e-4e4f-9d6b-3d7a1d0c2b10";
const PRACTICE = "11111111-1111-4111-8111-111111111111";
type Line = AiReadAnswer["lines"][number];
const L = (over: Partial<Line>): Line => ({ work: "work", work_words: null, price_words: null, pence: null, per_unit: false,
  quantity_words: null, quantity: null, unit: null, open_reason: null, ...over });
const answer = (lines: Line[], whole: AiReadAnswer["whole_job"] = null): AiReadAnswer => ({ version: "sq_airead_answer_v1", lines, whole_job: whole });
const fallback = (note: string) => extractCaptureFixture(ID, note, "sq-airead");
const saved = (p: JobRecordProposal) => p.lines.map(l => l.unitPricePence.value === null ? null
  : calculateNetLine(parseQuantity(l.quantity.value!), money(l.unitPricePence.value)).pence);

/** The money invariant: every saved price cites words of the note that read as exactly that figure. */
function everyFigureTraces(note: string, p: JobRecordProposal) {
  for (const line of p.lines) {
    if (line.unitPricePence.value === null) continue;
    const prov = line.unitPricePence.provenance;
    expect(prov.kind).toBe("extracted");
    if (prov.kind !== "extracted") continue;
    expect(spokenFigurePence(note.slice(prov.span.start, prov.span.end))).toBe(line.unitPricePence.value);
    if (line.quantity.value !== "1" || line.quantity.provenance.kind === "extracted") {
      const q = line.quantity.provenance;
      expect(q.kind).toBe("extracted");
      if (q.kind === "extracted") expect(spokenCount(note.slice(q.span.start, q.span.end))).toBe(Number(line.quantity.value));
    }
  }
}

describe("spokenFigurePence", () => {
  it.each([
    ["£1,150", 115000], ["£275.50", 27550], ["280 quid", 28000], ["two hundred and eighty quid", 28000], ["six fifty", 65000],
    ["nine ninety nine", 99900], ["two ten quid", 21000], ["twelve hundred", 120000], ["three and a half grand", 350000],
    ["a ton", 10000], ["a grand", 100000], ["1.5 grand", 150000], ["3k", 300000], ["two thousand four hundred and fifty quid", 245000],
    ["one hundred and fifteen pounds", 11500], ["forty", 4000], ["one oh five", 10500],
  ])("%s is %i pence", (words, pence) => expect(spokenFigurePence(words)).toBe(pence));
  it.each(["21 50", "£2 60", "two grand and a bit", "between 300 and 350", "300 or 350", "four hundred odd", "fiddy", "one point two grand",
    "two to three hundred", "£300 £400", "hundred and for", "and", "", "2 100 and 60 quid", "four hundred and",
    // SQ-18: scale words never nest.
    "two thousand and forty five hundred pounds", "one thousand twelve hundred"])("%s reads as nothing", words =>
    expect(spokenFigurePence(words)).toBeNull());
});

describe("spokenCount", () => {
  it.each([["seven", 7], ["14.5", 14.5], ["8.5 metres squared", 8.5], ["three days", 3], ["twelve", 12], ["two and a half", 2.5]])("%s is %d", (w, n) =>
    expect(spokenCount(w)).toBe(n));
  it.each(["3 or 4", "a few", "seven 8", "", "a"])("%s reads as nothing", w => expect(spokenCount(w)).toBeNull());
});

describe("findSaid", () => {
  it("finds whole words only, ignoring case and spacing", () => {
    expect(findSaid("Fit door £150. Paint  Door £1500.", "£150")).toEqual([{ start: 9, end: 13 }]);
    expect(findSaid("Paint  Door", "paint door")).toHaveLength(1);
  });
});

describe("SQ-AIREAD proposal", () => {
  const note = "Kitchen. Supply and fit six double sockets at £45 each. Move the cooker switch, sixty quid. Hall repaint, about £300.";
  it("saves cited, checked prices and opens the hedged one", async () => {
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work: "sockets", work_words: "Supply and fit six double sockets", price_words: "£45", pence: 4500, per_unit: true, quantity_words: "six", quantity: 6, unit: "each" }),
      L({ work: "cooker switch", work_words: "Move the cooker switch", price_words: "sixty quid", pence: 6000 }),
      L({ work: "hall repaint", work_words: "Hall repaint", price_words: "£300", pence: 30000 }),
    ]));
    expect(out.status).toBe("read");
    expect(saved(out.proposal)).toEqual([27000, 6000, null]);
    expect(out.proposal.questions.map(q => q.question.value)).toEqual([expect.stringContaining("not firm")]);
    everyFigureTraces(note, out.proposal);
  });

  it("never saves a figure the note's words do not say", async () => {
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work_words: "Move the cooker switch", price_words: "sixty quid", pence: 6500 }), // model's figure differs from its words
      L({ work: "invented", price_words: "£90", pence: 9000 }), // words not in the note
      L({ work_words: "Supply and fit six double sockets", price_words: "£45", pence: 4500, per_unit: true, quantity_words: "eight", quantity: 8 }), // count not said
    ]));
    expect(saved(out.proposal)).toEqual([null, null, null]);
    expect(out.proposal.questions).toHaveLength(3);
  });

  it("opens a price that a later correction in the same sentence changes", async () => {
    const n = "Driveway jet wash is £200, no sorry, 280 quid. Worktop fit is 250 quid, wait, it's £380 not 250 quid.";
    const out = aiReadProposal(await fallback(n), ID, n, answer([
      L({ work_words: "Driveway jet wash", price_words: "£200", pence: 20000 }),
      L({ work_words: "Worktop fit", price_words: "£380", pence: 38000 }),
    ]));
    expect(saved(out.proposal)).toEqual([null, null]);
    const final = aiReadProposal(await fallback(n), ID, n, answer([L({ work_words: "Driveway jet wash", price_words: "280 quid", pence: 28000 })]));
    expect(saved(final.proposal)).toEqual([28000]);
  });

  it("does not let two lines claim the same words", async () => {
    const n = "Paint the hall £150.";
    const out = aiReadProposal(await fallback(n), ID, n, answer([L({ price_words: "£150", pence: 15000 }), L({ price_words: "£150", pence: 15000 })]));
    expect(saved(out.proposal)).toEqual([15000, null]);
  });

  it("keeps a whole-job price only when it is the exact total of saved lines", async () => {
    const n = "Labour 300 quid, materials 200 quid, so 500 quid all in.";
    const lines = [L({ work_words: "Labour", price_words: "300 quid", pence: 30000 }), L({ work_words: "materials", price_words: "200 quid", pence: 20000 })];
    expect(aiReadProposal(await fallback(n), ID, n, answer(lines, { words: "500 quid", pence: 50000 })).proposal.wholeJobPrice?.pence).toBe(50000);
    expect(aiReadProposal(await fallback(n), ID, n, answer(lines.slice(0, 1), { words: "500 quid", pence: 50000 })).proposal.wholeJobPrice).toBeUndefined();
  });

  it("returns the rules reader's proposal for a bad or empty answer", async () => {
    const p = await fallback(note);
    for (const bad of [null, {}, { version: "sq_airead_answer_v1", lines: [], whole_job: null }, { ...answer([L({ pence: -5 })]) }, "text"]) {
      const out = aiReadProposal(p, ID, note, bad);
      expect(out.status).toBe("skipped");
      expect(out.proposal).toBe(p);
    }
  });

  it("keeps a bare figure only with the Q137 confirm question, which blocks the row until confirmed", async () => {
    const note = "Fit the vanity unit, six hundred. Tile the wall, twelve. Fit sink £180.";
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work: "vanity", work_words: "Fit the vanity unit", price_words: "six hundred", pence: 60000 }),
      L({ work: "tile", work_words: "Tile the wall", price_words: "twelve", pence: 1200 }),
      L({ work: "sink", work_words: "Fit sink", price_words: "£180", pence: 18000 }),
    ], { words: "£180", pence: 18000 }));
    expect(saved(out.proposal)).toEqual([60000, 1200, 18000]);
    const asks = out.proposal.questions.map(q => bareAmountAsk(q.question.value));
    expect(asks.filter(Boolean)).toEqual([{ pence: 60000, description: "Fit the vanity unit" }, { pence: 1200, description: "Tile the wall" }]);
    const rows = out.proposal.lines.map((l, i) => ({ scopeItemId: String(i), description: l.description.value, unitPricePence: l.unitPricePence.value, disposition: "accepted" }));
    const qs = out.proposal.questions.map(q => ({ question: q.question.value, answer: "yes", disposition: "answered" }));
    expect(unconfirmedBareRows(rows, qs, rows).map(r => r.description)).toEqual(["Fit the vanity unit", "Tile the wall"]);
    expect(out.proposal.wholeJobPrice).toBeUndefined();
    everyFigureTraces(note, out.proposal);
  });

  it("treats £, pounds, quid, k and grand as money and anything else as bare", () => {
    const at = (note: string, words: string) => findSaid(note, words)[0]!;
    expect(saidBare("sink £180 ok", at("sink £180 ok", "180"))).toBe(false);
    expect(saidBare("sink 180 quid", at("sink 180 quid", "180"))).toBe(false);
    expect(saidBare("sink 3k", at("sink 3k", "3k"))).toBe(false);
    expect(saidBare("two grand", at("two grand", "two grand"))).toBe(false);
    expect(saidBare("sink one eighty.", at("sink one eighty.", "one eighty"))).toBe(true);
  });

  it("opens a bare figure with pence, and any price the recogniser was unsure of", async () => {
    const note = "Fit tap 45.50. Fit sink £180. Fit bath £400.";
    const unsure = [{ start: note.indexOf("£400"), end: note.indexOf("£400") + 4 }];
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work: "tap", work_words: "Fit tap", price_words: "45.50", pence: 4550 }),
      L({ work: "sink", work_words: "Fit sink", price_words: "£180", pence: 18000 }),
      L({ work: "bath", work_words: "Fit bath", price_words: "£400", pence: 40000 }),
    ]), { unsure });
    expect(out.status).toBe("read");
    expect(saved(out.proposal)).toEqual([null, 18000, null]);
    expect(out.proposal.questions.some(q => q.question.value.includes("unclear"))).toBe(true);
  });

  it("narrows cited words to the figure itself, and still saves only what reads exactly", async () => {
    const note = "Labourer 260 quid a day for 2 days. Fit fascia, the fascia and soffit replacement is 1900 pounds.";
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work: "labourer", work_words: "Labourer", price_words: "260 quid a day", pence: 26000, per_unit: true, quantity_words: "2 days", quantity: 2, unit: "day" }),
      L({ work: "fascia", work_words: "Fit fascia", price_words: "the fascia and soffit replacement is 1900 pounds", pence: 190000 }),
    ]));
    expect(saved(out.proposal)).toEqual([52000, 190000]);
    everyFigureTraces(note, out.proposal);
    const span = narrowSaid(note, findSaid(note, "260 quid a day")[0]!, spokenFigurePence, 26000)!;
    expect(note.slice(span.start, span.end)).toBe("260 quid");
    expect(narrowSaid(note, findSaid(note, "260 quid a day")[0]!, spokenFigurePence, 27000)).toBeNull();
  });

  it("opens both figures when options are given, and asks about materials charged on top", async () => {
    const note = "Kitchen floor tiling, five ninety for the plain or 740 pounds for the designer, she's going with the plain. Garage rewire 410 quid and then materials extra.";
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work: "tiling", work_words: "Kitchen floor tiling", price_words: "740 pounds", pence: 74000 }),
      L({ work: "rewire", work_words: "Garage rewire", price_words: "410 quid", pence: 41000 }),
    ]));
    expect(saved(out.proposal)).toEqual([null, 41000]);
    expect(out.proposal.questions.some(q => q.question.value.startsWith("Materials were said"))).toBe(true);
  });

  it("stays fast on a long note with no full stops", async () => {
    const note = `Fit sink £180 ${"or maybe the other one or ".repeat(2000)}`;
    const t = performance.now();
    aiReadProposal(await fallback("Fit sink £180."), ID, note, answer([L({ work: "sink", work_words: "Fit sink", price_words: "£180", pence: 18000 })]));
    expect(performance.now() - t).toBeLessThan(1000);
  });

  it("opens, rather than discards, lines with a zero price, a missing rate flag or an unknown unit", async () => {
    const note = "Fit basin for nothing. Labourer £25 a go, nine visits. Fit sink £180.";
    const raw = { version: "sq_airead_answer_v1", whole_job: null, lines: [
      { work: "basin", work_words: "Fit basin", price_words: "for nothing", pence: 0, per_unit: false, quantity_words: null, quantity: null, unit: null, open_reason: "free ".repeat(100) },
      { work: "labourer", work_words: "Labourer", price_words: "£25", pence: 2500, open_reason: null },
      { work: "labourer", work_words: "Labourer", price_words: "£25", pence: 2500, per_unit: true, quantity_words: "nine", quantity: 9, unit: "visit", open_reason: null },
      { work: "sink", work_words: "Fit sink", price_words: "£180", pence: 18000, per_unit: false, quantity_words: null, quantity: null, unit: null, open_reason: null },
    ] };
    const out = aiReadProposal(await fallback(note), ID, note, raw);
    expect(out.status).toBe("read");
    expect(saved(out.proposal)).toEqual([null, null, null, 18000]);
  });

  it("multiplies only a figure said as a rate, and asks when it may be the price for the lot", async () => {
    const note = "Scaffold tower for 3 days, £150. Fit 3 doors at £100. Labourer 260 quid a day for 2 days. Tile 12 square metres, £35 per square metre.";
    const L3 = (work: string, price: string, pence: number, qw: string, q: number) => L({ work, work_words: work, price_words: price, pence, per_unit: true, quantity_words: qw, quantity: q });
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L3("Scaffold tower", "£150", 15000, "3 days", 3), L3("Fit 3 doors", "£100", 10000, "3", 3),
      L3("Labourer", "260 quid", 26000, "2 days", 2), L3("Tile", "£35", 3500, "12 square metres", 12),
    ]));
    expect(saved(out.proposal)).toEqual([null, 30000, 52000, 42000]);
  });

  describe("review findings (desktop Codex, c6bba3a7)", () => {
    const one = async (note: string, line: Partial<Line>) => aiReadProposal(await fallback(note), ID, note, answer([L({ work: "w", work_words: null, ...line })]));
    it("P1-1: never keeps part of a larger amount", async () => {
      for (const [note, words, pence] of [
        ["Fit basin two hundred and fifty quid.", "two hundred and fifty quid", 5000],
        ["Fit basin two hundred and fifty quid.", "fifty quid", 5000],
        ["Fit basin six fifty.", "six", 600],
        ["Fit basin twenty five quid.", "twenty", 2000],
        ["Fit basin 1 200 pounds.", "200 pounds", 20000],
        ["Fit basin 2 thousand pounds.", "2", 200],
        ["Fit basin three grand and five hundred.", "three grand and five hundred", 300000],
        ["Fit basin three grand and five hundred.", "three grand", 300000],
        ["Fit basin two grand and a half.", "two grand", 200000],
      ] as const) {
        const out = await one(note, { price_words: words, pence });
        expect(saved(out.proposal), note + words).toEqual([null]);
      }
      expect(saved((await one("Fit basin £250, done.", { price_words: "250", pence: 25000 })).proposal)).toEqual([25000]);
    });
    it("P1-2: a price said including VAT is asked, with the gross question", async () => {
      for (const note of ["Fit sink £120 including VAT.", "Fit sink £120 inc VAT.", "All prices include VAT. Fit sink £120."]) {
        const out = await one(note, { price_words: "£120", pence: 12000 });
        expect(saved(out.proposal), note).toEqual([null]);
        expect(out.proposal.questions.some(q => q.question.value.includes("including VAT. Confirm the price before VAT")), note).toBe(true);
      }
      expect(saved((await one("Fit sink £120 plus VAT.", { price_words: "£120", pence: 12000 })).proposal)).toEqual([12000]);
    });
    it("P1-3: a rate is never saved as one price when the model says it is not a rate", async () => {
      for (const note of ["Supply and fit six sockets at £45 each.", "Labourer £260 a day.", "Skirting £12 per metre, 11 metres."]) {
        const out = await one(note, { price_words: note.match(/£\d+/u)![0], pence: Number(note.match(/£(\d+)/u)![1]) * 100, per_unit: false });
        expect(saved(out.proposal), note).toEqual([null]);
      }
    });
    it("P2-4: range ends and starting prices are asked", async () => {
      for (const [note, words, pence] of [["Fit sink £200 to £300.", "£200", 20000], ["Fit sink £200 to £300.", "£300", 30000], ["Fit sink 200-300 quid.", "300 quid", 30000], ["Fit sink from £200.", "£200", 20000]] as const) {
        expect(saved((await one(note, { price_words: words, pence })).proposal), note + words).toEqual([null]);
      }
    });
  });

  it("SQ-36: asks about a hedged count and a restated total, and never moves the patio rate onto the turf", async () => {
    const note = "Front garden, lay the new turf, about sixty square metres, six pound a metre, and the porcelain patio out the back, twenty two square metres at ninety five pounds a metre. So the patio on its own is two thousand and ninety pounds. Then the fence, somewhere between eight and nine hundred depending on the posts.";
    const turf = L({ work: "turf", work_words: "lay the new turf", price_words: "six pound", pence: 600, per_unit: true, quantity_words: "about sixty square metres", quantity: 60, unit: "m2" });
    const patio = L({ work: "patio", work_words: "porcelain patio", price_words: "ninety five pounds", pence: 9500, per_unit: true, quantity_words: "twenty two square metres", quantity: 22, unit: "m2" });
    const again = L({ work: "patio", work_words: "the patio on its own", price_words: "two thousand and ninety pounds", pence: 209000 });
    const fence = L({ work: "fence", work_words: "the fence", open_reason: "range" });
    for (const lines of [[turf, patio, fence], [turf, patio, again, fence],
      [L({ ...turf, price_words: "ninety five pounds", pence: 9500, per_unit: false, quantity_words: null, quantity: null }), again, fence]]) {
      const out = aiReadProposal(await fallback(note), ID, note, answer(lines));
      expect(saved(out.proposal).filter(v => v !== null)).toEqual([209000]);
      everyFigureTraces(note, out.proposal);
    }
  });

  it("SQ-36 review: asks about a hedge inside the cited count, and keeps an unrelated price equal to a rate total", async () => {
    const hedged = "Turf sixty square metres or so, £6 a metre.";
    const a = aiReadProposal(await fallback(hedged), ID, hedged, answer([L({ work: "turf", work_words: "Turf", price_words: "£6", pence: 600, per_unit: true, quantity_words: "sixty square metres or so", quantity: 60, unit: "m2" })]));
    expect(saved(a.proposal)).toEqual([null]);
    const doors = "Fit three doors at £100 each. Paint the hallway £300.";
    const b = aiReadProposal(await fallback(doors), ID, doors, answer([
      L({ work: "doors", work_words: "Fit three doors", price_words: "£100", pence: 10000, per_unit: true, quantity_words: "three", quantity: 3, unit: "each" }),
      L({ work: "hallway", work_words: "Paint the hallway", price_words: "£300", pence: 30000 })]));
    expect(saved(b.proposal)).toEqual([30000, 30000]);
  });

  it("still saves two separate single prices that happen to match", async () => {
    const note = "Paint the bedroom £300. Paint the landing £300.";
    const out = aiReadProposal(await fallback(note), ID, note, answer([
      L({ work: "bedroom", work_words: "Paint the bedroom", price_words: "£300", pence: 30000 }),
      L({ work: "landing", work_words: "Paint the landing", price_words: "£300", pence: 30000 })]));
    expect(saved(out.proposal)).toEqual([30000, 30000]);
  });

  it("set D + outside review: a note that asks the customer to choose keeps no price when it has more than one line", async () => {
    const asked = async (note: string, lines: Line[]) => saved(aiReadProposal(await fallback(note), ID, note, answer(lines)).proposal);
    // Same item, no "or".
    expect(await asked("Chrome tap eighty fitted brass tap one twenty fitted plus VAT let me know", [
      L({ work: "chrome tap", work_words: "Chrome tap", price_words: "eighty", pence: 8000 }),
      L({ work: "brass tap", work_words: "fitted brass tap", price_words: "one twenty", pence: 12000 })])).toEqual([null, null]);
    // Different items as alternatives (review P1, mixed nouns).
    expect(await asked("Chrome tap £80 fitted, or a mixer £120 fitted, let me know which.", [
      L({ work: "chrome tap", work_words: "Chrome tap", price_words: "£80", pence: 8000 }),
      L({ work: "mixer", work_words: "a mixer", price_words: "£120", pence: 12000 })])).toEqual([null, null]);
    // One option already open (review P1, open sibling).
    expect(await asked("Basic shower about £300, or the thermostatic one £450, let me know.", [
      L({ work: "basic shower", work_words: "Basic shower", price_words: "£300", pence: 30000, open_reason: "about" }),
      L({ work: "thermostatic shower", work_words: "the thermostatic one", price_words: "£450", pence: 45000 })])).toEqual([null, null]);
    // A single priced line with a sign-off is kept.
    expect(await asked("Fit new tap £80, let me know when suits.", [
      L({ work: "tap", work_words: "Fit new tap", price_words: "£80", pence: 8000 })])).toEqual([8000]);
    // No choice words: two taps stay two lines.
    expect(await asked("Fit kitchen tap £80. Fit bathroom tap £120.", [
      L({ work: "kitchen tap", work_words: "Fit kitchen tap", price_words: "£80", pence: 8000 }),
      L({ work: "bathroom tap", work_words: "Fit bathroom tap", price_words: "£120", pence: 12000 })])).toEqual([8000, 12000]);
  });

  it("Codex A16: choices across sentences and 'either one' keep no price; the choice question replaces a bare confirm", async () => {
    const read = async (note: string, lines: Line[], whole: AiReadAnswer["whole_job"] = null) => aiReadProposal(await fallback(note), ID, note, answer(lines, whole));
    const qs = (p: JobRecordProposal) => p.questions.map(q => q.question.value);
    // P1-1: "either one" as an instruction.
    const a = await read("Chrome tap £80. Brass tap £120. Either one is fine.", [
      L({ work: "chrome tap", work_words: "Chrome tap", price_words: "£80", pence: 8000 }),
      L({ work: "brass tap", work_words: "Brass tap", price_words: "£120", pence: 12000 })]);
    expect(saved(a.proposal)).toEqual([null, null]);
    expect(a.savedLines).toBe(0); expect(a.openLines).toBe(2);
    expect(qs(a.proposal).filter(q => q.includes("choice between options"))).toHaveLength(2);
    // "either one thousand…" is a figure, not a choice.
    const b = await read("Fit the kitchen, either one thousand eight hundred quid. Tile the hall £300.", [
      L({ work: "kitchen", work_words: "Fit the kitchen", price_words: "one thousand eight hundred quid", pence: 180000 }),
      L({ work: "hall", work_words: "Tile the hall", price_words: "£300", pence: 30000 })]);
    expect(qs(b.proposal).some(q => q.includes("choice between options"))).toBe(false);
    // P1-2: the choice is said across sentences, different items, no cue word other than a leading "Or".
    const c = await read("Fit a chrome tap £80. Or fit a mixer £120.", [
      L({ work: "chrome tap", work_words: "Fit a chrome tap", price_words: "£80", pence: 8000 }),
      L({ work: "mixer", work_words: "fit a mixer", price_words: "£120", pence: 12000 })], { words: "£200", pence: 20000 });
    expect(saved(c.proposal)).toEqual([null, null]);
    expect(c.proposal.wholeJobPrice).toBeUndefined();
    expect(qs(c.proposal).filter(q => q.includes("choice between options"))).toHaveLength(2);
    // Open sibling, no "or": the first option has no price, the second is firm.
    const d = await read("Basic shower, not priced yet. Thermostatic shower £450. Let me know which.", [
      L({ work: "basic shower", work_words: "Basic shower" }),
      L({ work: "thermostatic shower", work_words: "Thermostatic shower", price_words: "£450", pence: 45000 })]);
    expect(saved(d.proposal)).toEqual([null, null]);
    expect(qs(d.proposal).some(q => q.includes("choice between options"))).toBe(true);
    // P2-2: a bare figure opened by the choice pass loses its "is that £…?" confirm question.
    const e = await read("Chrome tap eighty fitted brass tap one twenty fitted let me know", [
      L({ work: "chrome tap", work_words: "Chrome tap", price_words: "eighty", pence: 8000 }),
      L({ work: "brass tap", work_words: "fitted brass tap", price_words: "one twenty", pence: 12000 })]);
    expect(qs(e.proposal).some(q => /no pounds/u.test(q))).toBe(false);
    expect(qs(e.proposal).filter(q => q.includes("choice between options"))).toHaveLength(2);
  });

  it("keeps questions inside the 500-character limit", () => {
    expect(aiReadQuestion("x".repeat(900), "the price was not firm", "y".repeat(120)).length).toBeLessThanOrEqual(500);
  });
});

describe("SQ-AIREAD switch", () => {
  const n = "Fit new sink £180.";
  const gate = (over: Partial<CrossCheckSwitch> = {}): CrossCheckSwitch => ({ enabled: true, tenantId: PRACTICE, practiceTenantId: PRACTICE,
    environment: "synthetic_demo", reserve: async () => "day", settle: async () => {}, timeoutMs: 1_000, ...over });
  const model = (call: CrossCheckModel["call"]): CrossCheckModel => ({ worstCostMicroUsd: () => 100, call });
  const good = model(async () => ({ answer: answer([L({ work_words: "Fit new sink", price_words: "£180", pence: 18000 })]), costMicroUsd: 3 }));

  it("reads only when on, in practice, for the practice tenant, with room in the cap", async () => {
    const p = await fallback(n);
    expect((await runAiRead(p, ID, n, good, gate())).status).toBe("read");
    for (const [g, why] of [[gate({ enabled: false }), "off"], [gate({ environment: "production" }), "not_practice"],
      [gate({ tenantId: ID }), "not_practice"], [gate({ reserve: async () => null }), "daily_cap"]] as const) {
      const out = await runAiRead(p, ID, n, good, g);
      expect(out).toMatchObject({ status: "skipped", reason: why });
      expect(out.proposal).toBe(p);
    }
    expect((await runAiRead(p, ID, n, null, gate())).reason).toBe("off");
  });

  it("falls back and settles the worst case on a failed or slow call", async () => {
    const p = await fallback(n);
    const settled: number[] = [];
    const g = gate({ timeoutMs: 20, settle: async (_r, _w, actual) => { settled.push(actual); } });
    expect((await runAiRead(p, ID, n, model(async () => { throw new CrossCheckCallError(null); }), g)).proposal).toBe(p);
    expect((await runAiRead(p, ID, n, model(() => new Promise(() => {})), g)).proposal).toBe(p);
    expect((await runAiRead(p, ID, n, model(async () => { throw new CrossCheckCallError(42); }), g)).proposal).toBe(p);
    expect(settled).toEqual([100, 100, 42]);
  });

  it("shows the model the note only", () => {
    const prompt = aiReadPrompt(n);
    expect(JSON.parse(prompt.user)).toEqual({ note: n });
  });
});
