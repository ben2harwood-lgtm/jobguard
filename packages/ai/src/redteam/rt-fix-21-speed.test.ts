import { threadCpuUsage as cpuUsage } from "node:process";
import { describe, expect, it } from "vitest";
import { CaptureFixtureError, parseCaptureFixture, revisedPriceLines } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// RT-FIX-21 items 0, 6 and 12: long notes at the 50,000-character limit read in well under a second (they took 3-6 s).
// Count only this synchronous reader thread, excluding time descheduled on a busy runner.
const bestOfThree = (read: () => unknown) => {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const start = cpuUsage();
    try { read(); } catch (error) {
      if (!(error instanceof CaptureFixtureError && error.code === "FIXTURE_STRUCTURE_REQUIRED")) throw error;
    }
    const { user, system } = cpuUsage(start);
    best = Math.min(best, (user + system) / 1_000);
  }
  return best;
};
const fill = (head: string, unit: string, tail = "x") => (head + unit.repeat(Math.ceil((49_990 - head.length) / unit.length))).slice(0, 49_990) + tail;
describe("RT-FIX-21 speed at the input limit", () => {
  it.each([
    ["0: number words without a unit (spoken-amount scan)", fill("Fit door ", "one ")],
    ["0: number words with 'and'", fill("Fit door ", "one and ")],
    ["0: a room total followed by number words", fill("Kitchen all in £500 ", "two hundred and ")],
    ["6: a long suffix of spaces, tabs and 'for' (customer clause scan)", fill("Paint walls for \t", " \t for")],
    ["6 (repair 4): one whitespace run after 'for' (customer clause scan)", fill("Paint walls for Mr Example", " ")],
    ["6 (repair 4): many 'for' clauses each before a whitespace run", fill("", "for Mr Example" + " ".repeat(400))],
    ["12: repeated total phrases in one clause", fill("", "Kitchen all in £500 and ")],
    ["12: repeated whole-job phrases", fill("", "for the whole job one ")],
    // #1260 pre-review P1: repeated room-change cue words.
    ["#1260: repeated cue words", fill("", "moving on ")],
    ["#1260: repeated back", fill("now ", "back ")],
    ["#1260: repeated cue words before a room", fill("", "now back to the whole ")],
    ["SQ-ST-04 (#1310 P1-1): discount cues with an open 'if they'", fill("Fit door £100. ", "knock fifty off if they pay ")],
    ["SQ-ST-04 (#1310 P1-1): repeated 'discounted'", fill("Fit door £100. ", "discounted ")],
    ["SQ-ST-04 (#1310 P1-1): repeated half price", fill("Fit gate £100. ", "do the gate half price do do ")],
    ["SQ-ST-04 (#1310 P1-1): repeated knock off", fill("Fit door £100. ", "knock fifty off ")],
    ["SQ-ST-04 (#1310 P1-1): repeated round down", fill("Fit gate £100. ", "round the gate down ")],
    ["SQ-ST-04 (#1310 P1-1): repeated cash price", fill("Fit worktop £500 ", "or four fifty if it's cash ")],
    ["SQ-ST-03: repeated provisional sums", fill("Fit door £100 ", "allow a provisional sum of £50 ")],
    ["SQ-ST-03: repeated about and a price", fill("Fit door ", "about £50 about ")],
    ["SQ-ST-03: repeated spoken ranges", fill("Fit door ", "two to three hundred quid ")],
    ["SQ-ST-03: repeated 'between' with no 'and'", fill("Fit door £100 ", "between ten ")],
    ["SQ-ST-05: repeated corrections after one price", fill("Fit door £100. ", "sorry, two hundred ")],
    ["SQ-ST-05: repeated unsure prices", fill("Fit door £100 ", "or was it ninety ")],
    ["SQ-ST-05: repeated item again", fill("Item one, fit door £100. ", "item one again, ninety ")],
    ["SQ-ST-05: repeated 'I said … but'", fill("Fit door £100. ", "I said ten but ")],
    // SQ-ST-07: the part-price scan (labour, materials, possessive part nouns and stated wholes).
    ["SQ-ST-07: repeated labour and materials halves", fill("Tile the splashback, ", "labour sixty pounds and materials forty, ")],
    ["SQ-ST-07: repeated part words without figures", fill("Tile the splashback, ", "labour's materials and ")],
    ["SQ-ST-07: repeated possessive part nouns", fill("Tile the splashback £200 ", "the grout's forty and ")],
    ["SQ-ST-07: many part-priced lines", fill("", "Tile the splashback, labour £60 and materials £40. ")],
    ["SQ-ST-07: repeated stated wholes", fill("Tile the splashback, labour £120 ", "so a hundred and ")],
  ])("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(50_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      // Best of three, so one slow moment on a busy CI runner can't fail it (one read hit 1,009 ms there).
      // ~0.05-0.2 s locally; the quadratic reads these guard against took 3-6 s on every attempt.
      expect(bestOfThree(() => read("s", text))).toBeLessThan(1_000);
    }
  }, 30_000);

  // #1314 desktop review (after merge) P3-7: "many part-priced lines" above passes the 100-row limit and is refused before
  // the part scan runs. This draft stays inside the limit, so it must parse and the scan itself is timed.
  it("SQ-ST-07: a valid 45-row part-priced draft parses and stays fast", () => {
    const rooms = ["kitchen", "hall", "bathroom", "landing", "lounge", "utility", "porch", "garage", "study", "nursery", "cloakroom", "dining room", "en suite", "loft", "conservatory"]
      .flatMap(room => ["front", "back", "side"].map(side => `${side} ${room}`));
    // #1401 desktop review P3-9: one amount read as a price and one bare spoken part, so every row reaches the part check.
    const text = rooms.map(room => `Tile the ${room} splashback, labour £60 and materials forty.`).join(" ");
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      expect(() => read("s", text)).not.toThrow();
      expect(bestOfThree(() => read("s", text))).toBeLessThan(1_000);
    }
    // Every row was read (inside the 100-row limit) and no half was saved.
    const record = parseCaptureFixture("s", text);
    expect(record.lines.length).toBe(45);
    expect(record.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    const partsAsked = record.questions.filter(question => /said in parts/u.test(question.question.value));
    expect(partsAsked).toHaveLength(45);
  }, 30_000);
});

const correctionBudgetMs = 750;
it("detects a reader that spends more than the correction budget on every attempt", () => {
  const best = bestOfThree(() => {
    const start = cpuUsage();
    let elapsed;
    do {
      readSpokenJob("s", "Fit door £100, hang on, £120.");
      elapsed = cpuUsage(start);
    } while (elapsed.user + elapsed.system < correctionBudgetMs * 1_000);
  });
  expect(best).toBeGreaterThanOrEqual(correctionBudgetMs);
}, 30_000);

// SQ-ST-05 (#1315): "Fit door £100, hang on, £120, hang on, £120, …" at the limit. Both readers already take ~1 s on CI
// for this shape before the correction pass (base cost in plainDraft/checkSpokenNumbers, tracked separately), so the
// correction pass itself is timed here: one cue per clause, linear in the note.
it("SQ-ST-05: the correction pass stays linear on repeated 'hang on' with prices", () => {
  const text = fill("Fit door £100, ", "hang on, £120, ");
  const rows = [{ description: "Fit door", pence: 10000, count: 1, start: 0 }];
  for (let at = text.indexOf("£120"); at >= 0 && rows.length < 2_000; at = text.indexOf("£120", at + 1)) rows.push({ description: "hang on", pence: 12000, count: 1, start: at - 9 });
  // Best of three; ~60 ms locally, but loaded CI runners still measured 258-285 ms. The quadratic pass this guards
  // against (0e4a563cf^) took 57.6 s, so 750 ms keeps a wide margin.
  expect(bestOfThree(() => revisedPriceLines(text, rows))).toBeLessThan(correctionBudgetMs);
});
