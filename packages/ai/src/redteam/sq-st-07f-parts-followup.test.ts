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
    expect(got.questions).toMatch(asked);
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
    expect(got.questions).toMatch(asked);
  });

  // Lane C's variants (#1403): the same parts with another job after them, and with a stated whole.
  it.each([
    "Paint the kitchen, labour one hundred and twenty, paint's £40. Paint the hall, a hundred pounds.",
    "TV bracket, I'll supply the bracket, thirty quid, and fit it for forty, so seventy. Paint the hall, a hundred pounds.",
  ])("parts with another job after them: %s", async text => {
    const got = await read(text);
    expect(got.rows.filter(([, total]) => total !== null)).toEqual([["Paint the hall", 10000]]);
    expect(got.questions).toMatch(/said in parts|Confirm price/u);
  });

  // Never over-reads: a supply noun, "supply only", the customer supplying, other named work, and inclusive prices.
  it.each([
    ["EV charger, 7.4 kilowatt Zappi on a 32 amp supply, fitted £950. The grant's 75 percent up to £350 but that's their side. Armoured cable, 10 metres at £14 a metre.", 95000],
    ["Single storey extension, 4 by 5 metres, full build to plaster, £24,500. Bifold doors, 3.6 metre, 3 panel, customer's supplying them, fitting's £650.", 65000],
    ["Tile the splashback, labour £120 and materials £40, so £160, and the hall paint's £90.", 9000],
    ["Fit the door, £300 for labour and materials.", 30000],
    ["Fit 3 doors for £200 labour only.", 20000],
    ["Supply and fit the door £300.", 30000],
  ] as const)("keeps an honest price: %s", async (text, pence) => {
    expect((await read(text)).rows.filter(([, total]) => total === pence)).toHaveLength(1);
  });

  it("a count with labour and no 'only' is still confirmed", async () => {
    const got = await read("Kitchen fit, 14 units, £2,800 labour. Worktop is 40 mil oak, 3 metres, cutting and fitting £260. Customer gets 10% off the labour if paid by the 30th.");
    expect(got.rows.map(([, total]) => total)).not.toContain(280000);
    expect(got.questions).toMatch(/£2,800/u);
  });
});
