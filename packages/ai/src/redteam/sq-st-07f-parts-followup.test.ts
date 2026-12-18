import { describe, expect, it } from "vitest";
import { savedQuote } from "./stress/saved.js";

// #1314 desktop review (after merge): materials and labour parts that still slipped past the SQ-ST-07 safeguard. Each row
// is checked on its own: the part row is open (no figure is worked out), the other job keeps its exact price, and the
// builder is asked for the whole price.
const read = async (text: string) => {
  const got = await savedQuote(text);
  return { rows: got.lines.map(line => [line.description, line.total] as const), questions: got.questions.join(" / ") };
};
const asked = /whole price|Confirm price/u;

describe("SQ-ST-07 follow-up: parts never saved as the whole line", () => {
  it("P1-1: customer details in the description never bypass the check", async () => {
    const got = await read("Paint walls for Mr Example at 9 Notreal Road, labour £200 and materials forty; woodwork in gloss £90.");
    expect(got.rows).toEqual([["Paint walls, labour £200 and materials forty", null], ["woodwork in gloss", 9000]]);
    expect(got.questions).toMatch(asked);
  });

  it("P1-2: a small named part under twenty still counts", async () => {
    const got = await read("Fit the extractor fan, labour sixty quid, fan’s fifteen. Paint the hall, a hundred pounds.");
    expect(got.rows.filter(([, total]) => total !== null)).toEqual([["Paint the hall", 10000]]);
    expect(got.rows.some(([description, total]) => /extractor fan/u.test(description) && total === null)).toBe(true);
    // Lane C (#1403) P3: the fan's own £15 is never saved either.
    expect(got.rows.map(([, total]) => total)).not.toContain(1500);
    expect(got.questions).toMatch(/said in parts/u);
  });

  it("P1-3: a material said as its own row reads back to the labour", async () => {
    const got = await read("Paint the kitchen, labour one hundred and twenty, paint’s £40.");
    expect(got.rows).toEqual([["Paint the kitchen, labour one hundred and twenty", null], ["paint’s", null]]);
    expect(got.questions).toMatch(asked);
  });

  it("P1-4: supplying a thing and fitting it are two parts of one price", async () => {
    const got = await read("I'll supply the bracket, thirty quid, and fit it for forty. Paint the hall, a hundred pounds.");
    expect(got.rows.filter(([, total]) => total !== null)).toEqual([["Paint the hall", 10000]]);
    for (const pence of [3000, 4000, 7000]) expect(got.rows.map(([, total]) => total)).not.toContain(pence);
    expect(got.questions).toMatch(/said in parts/u);
  });

  // Lane C's variants (#1403): the same parts with another job after them, and with a stated whole.
  // #1401 desktop review P3-10: every row is checked (the parts kept as open rows, the other job priced, the parts asked).
  it.each([
    ["Paint the kitchen, labour one hundred and twenty, paint's £40. Paint the hall, a hundred pounds.",
      [["Paint the kitchen, labour one hundred and twenty", null], ["paint's", null], ["Paint the hall", 10000]]],
    ["TV bracket, I'll supply the bracket, thirty quid, and fit it for forty, so seventy. Paint the hall, a hundred pounds.",
      [["supply the bracket", null], ["fit it for forty, so seventy", null], ["Paint the hall", 10000]]],
  ] as const)("parts with another job after them: %s", async (text, rows) => {
    const got = await read(text);
    expect(got.rows).toEqual(rows);
    expect(got.questions).toMatch(/said in parts/u);
  });

  // #1401 desktop review (after the follow-up): more ways a part slipped through, and the work beside it kept.
  it.each([
    ["P1-1 materials added on top", "Fit the door, £300 labour plus materials on top.", [["Fit the door, £300 labour plus materials on top", null]]],
    ["P1-2 a figure after labour only", "Fit the door, £200 labour only plus 40 for hinges.", [["Fit the door, £200 labour only plus 40 for hinges", null]]],
    ["P1-3 parts joined by 'and'", "Paint the kitchen, labour one hundred and twenty and paint’s £40.", [["Paint the kitchen, labour one hundred and twenty", null], ["paint’s", null]]],
    ["P1-4 a small fitting figure", "I'll supply the bracket, thirty quid, and fit it for fifteen.", [["supply the bracket", null], ["fit it for fifteen", null]]],
    ["P1-5 a supply price with pence", "I'll supply the bracket, £30.50, and fit it for forty.", [["supply the bracket", null], ["fit it for forty", null]]],
    ["P2-6 other work before the parts", "Fit outside light £180, paint the kitchen, labour one hundred and twenty, paint’s £40.",
      [["Fit outside light", 18000], ["paint the kitchen, labour one hundred and twenty", null], ["paint’s", null]]],
  ] as const)("%s", async (_name, text, rows) => {
    const got = await read(text);
    expect(got.rows).toEqual(rows);
    expect(got.questions).toMatch(/said in parts/u);
  });

  // Lane C's cases from #1403 desktop round 1 (fixtures in /mnt/project-files/jobguard-v2/hardening/sqst07-1403/fixtures.json).
  it.each([
    ["multiword supply with 'for'", "Supply the TV bracket for thirty quid and fit it for forty, so seventy. Paint the hall, a hundred pounds.", [3000, 4000]],
    ["an unpriced supply before the fit", "Supply the bracket, thirty and fit it for £40. Paint the hall, a hundred pounds.", [3000, 4000]],
    ["the fit said before the supply", "Fit the bracket for £40 and supply it for thirty quid. Paint the hall, a hundred pounds.", [3000, 4000]],
    ["plus fifteen for the fan", "Fit the extractor fan, labour sixty quid plus fifteen for the fan. Paint the hall, a hundred pounds.", [6000, 1500]],
    ["labour for the walls", "Paint the kitchen, labour one hundred and twenty for the walls, paint's £40. Paint the hall, a hundred pounds.", [12000, 4000]],
  ] as const)("Lane C: no part saved alone: %s", async (_name, text, parts) => {
    const got = await read(text);
    for (const pence of parts) expect(got.rows.map(([, total]) => total)).not.toContain(pence);
    expect(got.rows.filter(([, total]) => total !== null)).toEqual([["Paint the hall", 10000]]);
    expect(got.questions).toMatch(/said in parts/u);
  });

  it.each([
    ["a separate fitting job", "Paint the kitchen labour £120 and fit that radiator for £300.", [30000]],
    ["a house number", "Paint walls for Mr Example at 9 Notreal Road, labour £200; woodwork in gloss £90.", [20000, 9000]],
    ["a duration", "Fit the extractor fan, labour two hours for £60. Paint the hall, a hundred pounds.", [6000, 10000]],
    ["batch-xm-0098-20", "Customer's getting the tiles themselves at 2 Mill Road, I'll just lay them, six hundred pounds labour. Grout is mine, thirty pounds.", [60000, 3000]],
  ] as const)("Lane C: keeps the price: %s", async (_name, text, kept) => {
    const totals = (await read(text)).rows.map(([, total]) => total);
    for (const pence of kept) expect(totals).toContain(pence);
  });

  // Never over-reads: a supply noun, "supply only", the customer supplying, other named work, and inclusive prices.
  it.each([
    ["EV charger, 7.4 kilowatt Zappi on a 32 amp supply, fitted £950. The grant's 75 percent up to £350 but that's their side. Armoured cable, 10 metres at £14 a metre.", 95000],
    ["Single storey extension, 4 by 5 metres, full build to plaster, £24,500. Bifold doors, 3.6 metre, 3 panel, customer's supplying them, fitting's £650.", 65000],
    ["Tile the splashback, labour £120 and materials £40, so £160, and the hall paint's £90.", 9000],
    ["Fit the door, £300 for labour and materials.", 30000],
    ["Supply and fit the door £300.", 30000],
    // #1401 desktop review P2-7, P2-8: a house number is not a figure; fitting other named work is a job of its own.
    ["Paint walls for Mr Example at 9 Notreal Road, £200 for labour and materials.", 20000],
  ] as const)("keeps an honest price: %s", async (text, pence) => {
    expect((await read(text)).rows.filter(([, total]) => total === pence)).toHaveLength(1);
  });

  it("a count with labour and no 'only' is still confirmed", async () => {
    const got = await read("Kitchen fit, 14 units, £2,800 labour. Worktop is 40 mil oak, 3 metres, cutting and fitting £260. Customer gets 10% off the labour if paid by the 30th.");
    expect(got.rows.map(([, total]) => total)).not.toContain(280000);
    expect(got.questions).toMatch(/£2,800/u);
  });
  // #1401 desktop review round 3 P1-1 and P1-2: a figure said "for" a material is a price, not a count, and materials
  // "charged separately" are a part still to price. Each door row stays open (both price orders).
  it.each([
    "Fit the door, 40 for hinges plus £200 labour only.",
    "Fit the door, £200 labour only plus 40 for hinges.",
    "Fit the door, £300 labour and materials charged separately.",
    "Fit the door, £300 labour and materials are extra.",
    // #1401 desktop review round 4 P1-1 to P1-3.
    "Fit the door, £300 labour and materials cost extra.",
    "Fit the door, 40 extra for hinges plus £200 labour only.",
    "Fit the door, £300 for parts and labour plus materials on top.",
    // #1401 desktop review round 5 P1-1 and P1-2 (conservative: a count before a labour-only price is asked about too).
    "Fit the door, £300 for parts and labour, plus materials on top.",
    "Fit the door, 40 towards hinges plus £200 labour only.",
    "Fit 3 doors for £200 labour only.",
    // #1401 desktop review round 6 P1-1 (conservative: inclusive wording counts only when tied straight to the price).
    "Fit the door, labour £300, I still need to price parts and materials.",
    "Fit the door, £300 for parts and labour, add fifteen for hinges.",
    // #1401 desktop review round 7 P1-1 and P1-2: another part or figure anywhere in the window keeps it asked.
    "Fit the door, labour still to price, £300 for parts and materials.",
    // #1401 desktop review round 8 P1-1: outstanding fitting.
    "Fit the door, fitting still to price, £300 for parts and materials.",
    // #1401 desktop review round 9 P1-1: another clause before the price.
    "Fit the door, hinges unpriced, £300 for parts and labour.",
    "Fit the door, delivery charge to be added, £300 for parts and labour.",
    "Fit the door, add fifteen for hinges, £300 for parts and labour.",
  ])("a part still to price keeps the door open: %s", async text => {
    const got = await read(text);
    expect(got.rows).toHaveLength(1);
    expect(got.rows[0]![0]).toMatch(/^Fit (?:the door|3 doors)/u);
    expect(got.rows[0]![1]).toBeNull();
    expect(got.questions).toMatch(asked);
  });
  // #1401 desktop review round 4 P2-4 and P2-5: separate counted work keeps both prices; a duration is not a price.
  // #1401 desktop review round 6 P3-5: each price is pinned to its own row.
  it("fitting those doors keeps each price on its own row", async () => {
    const got = await read("Supply the tiles for £300 and fit those doors for £200.");
    expect(got.rows.map(([description, total]) => [/tiles/u.test(description) ? "tiles" : /doors/u.test(description) ? "doors" : description, total])).toEqual([["tiles", 30000], ["doors", 20000]]);
  });
  it("fitting 3 other doors is not the tiles' other half", async () => {
    const got = await read("Supply the tiles for £300 and fit those 3 doors for £200.");
    // After SQ-ST-09 (#1311) landed, "3 doors for £200" asks each-or-all and stays open; it is still never the tiles' part.
    expect(got.rows.map(([, total]) => total)).toEqual([30000, null]);
    expect(got.questions).toMatch(/£200 each or for all/u);
  });
  it("a duration after for is not a second price", async () => {
    const got = await read("Fit the extractor fan, £60 labour for two hours.");
    expect(got.rows.map(([, total]) => total)).toEqual([6000]);
  });
});
