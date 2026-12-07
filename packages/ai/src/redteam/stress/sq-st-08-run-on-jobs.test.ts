import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { savedQuote, type StressCase } from "./saved.js";

// SQ-ST-08: run-on jobs. Two jobs said in one breath ("new radiator in the back bedroom £310, and power flush the
// system four hundred and fifty") stay two rows, each keeping only its own price, and no job's price is moved onto
// another job's row. Every case of the 7 Dec stress family f10 is checked in with its transcript and answer:
// 14 confirmed and 3 debatable.
type Case = StressCase & { family: "app_wrong" | "debatable" };
const cases = JSON.parse(readFileSync(new URL("./sq-st-08-run-on-jobs.v1.json", import.meta.url), "utf8")) as Case[];
const word = (text: string, work: string) => new RegExp(`(?<![\\p{L}])${work.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}])`, "iu").test(text);

describe("SQ-ST-08 run-on jobs (stress family f10)", () => {
  it("keeps all 17 checked-in cases", () => {
    expect(cases.filter(item => item.family === "app_wrong")).toHaveLength(14);
    expect(cases.filter(item => item.family === "debatable")).toHaveLength(3);
  });

  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const got = await savedQuote(item.text);
    const pence = (line: Case["truth"][number]) => [line.total_pence, ...(line.also_ok_pence ?? [])].filter(value => value !== null);
    const said = new Set(item.truth.flatMap(pence));
    const later = item.laterWrong.map(wrong => wrong.pence);
    const unsaid = got.lines.map(line => line.total).filter((total): total is number => total !== null && !said.has(total));
    expect(unsaid.filter(total => !later.includes(total)), `${item.id}: saved figures that were never said`).toEqual([]);
    // A priced row that names a job carries that job's own price, never a price said for another job.
    for (const row of got.lines.filter(line => line.total !== null && !later.includes(line.total))) {
      const named = item.truth.filter(line => word(row.description, line.work));
      if (!named.length) continue;
      expect(named.some(line => pence(line).includes(row.total!)), `${item.id}: "${row.description}" = ${row.total} is not its own price`).toBe(true);
      // Two jobs with prices of their own on one priced row: one of the prices was dropped.
      expect(named.filter(line => line.total_pence !== null).length, `${item.id}: "${row.description}" = ${row.total} merges priced jobs`).toBeLessThanOrEqual(1);
    }
  });
});

describe("SQ-ST-08 run-on rules", () => {
  const read = async (text: string) => (await savedQuote(text)).lines.map(line => [line.description, line.total] as const);

  it.each([
    ["Fit the new back door £680, decking at the back £1,150. Paint the hall, a hundred pounds.", [["decking at the back", 115000]]],
    ["Skim the bedroom ceiling £260, the walls £440. Paint the hall, a hundred pounds.", [["the walls", 44000]]],
    ["Fix the gate latch £25, re-hang the shed door for £30, and a new hinge on the bathroom cabinet £5.", [["a new hinge on the bathroom cabinet", 500]]],
    ["Lay the patio, forty square metres at fifty five pound a metre, that's two thousand two hundred, and turf the back lawn for six hundred and fifty pounds.", [["turf the back lawn", 65000]]],
    ["Replace eleven slates at twelve pound a slate, ridge repointing three hundred and twenty quid. Paint the hall, a hundred pounds.", [["ridge repointing", 32000]]],
  ] as const)("splits the second job onto its own row: %s", async (text, rows) => {
    const got = await read(text);
    for (const row of rows) expect(got).toContainEqual(row);
  });

  it.each([
    // A part, a total, an each price or a lot price after a priced clause is never a new job. (Whether the first part
    // may stand as the line price is SQ-ST-07's rule, not this one.)
    ["Rewire the upstairs, labour £2,400, cable and accessories £600. Paint the hall, a hundred pounds.", [60000]],
    ["Oak staircase, the staircase itself is £4,600 and the fitting's £1,900. Paint the hall, a hundred pounds.", [190000]],
    ["Lounge, skim two walls £320, skim the ceiling £260, lounge is £580. Paint the hall, a hundred pounds.", [58000]],
    ["Sink and tap, sink's £95, fitting both is £80. Paint the hall, a hundred pounds.", [8000]],
    ["Emergency lighting, four fittings, three hundred and twenty pounds for the four. Paint the hall, a hundred pounds.", [2000]],
  ] as const)("never makes a job out of a part or a total: %s", async (text, never) => {
    const totals = (await read(text)).map(([, total]) => total);
    for (const pence of never) expect(totals).not.toContain(pence);
  });
});

// Pre-review #1317 (P1-1): after a priced job, a total, a payment, a discount, an option, someone else's price, a trade
// figure, a rate or time, a restatement of the same work, work said to be included, or a part said after the price is
// never saved as a job of its own. Each of these asked before SQ-ST-08 and must still never save its second figure.
describe("SQ-ST-08 pre-review probes", () => {
  it.each([
    ["Fit new radiator £310, the overall price £1,350.", 135000],
    ["Fit new radiator £310, the bill £1,350.", 135000],
    ["Fit new radiator £310, the invoice £1,350.", 135000],
    ["Fit new radiator £310, the sum £1,350.", 135000],
    ["Fit new radiator £310, the figure £1,350.", 135000],
    ["Fit new radiator £310, the amount £1,350.", 135000],
    ["Fit new radiator £310, the final figure £1,350.", 135000],
    ["Fit new radiator £310, the final price £1,350.", 135000],
    ["Fit new radiator £310, both together £450.", 45000],
    ["Fit new radiator £310, the pair £450.", 45000],
    ["Fit new radiator £310, the two of them £450.", 45000],
    ["Fit new radiator £310, the radiator and flush £450.", 45000],
    ["Fit new radiator £310, doing both £450.", 45000],
    ["Fit new radiator £310, doing the lot £450.", 45000],
    ["Fit new radiator £310, everything £450.", 45000],
    ["Fit new radiator £310, everything else £450.", 45000],
    ["Fit new radiator £310, the saving £50.", 5000],
    ["Fit new radiator £310, the reduction £50.", 5000],
    ["Fit new radiator £310, money off £50.", 5000],
    ["Fit new radiator £310, the difference £80.", 8000],
    ["Fit new radiator £310, the balance £200.", 20000],
    ["Fit new radiator £310, the first payment £200.", 20000],
    ["Fit new radiator £310, the final payment £200.", 20000],
    ["Fit new radiator £310, the second payment £200.", 20000],
    ["Fit new radiator £310, the outstanding £200.", 20000],
    ["Fit new radiator £310, the amount left £200.", 20000],
    ["Fit new radiator £310, the retention £200.", 20000],
    ["Fit new radiator £310, the next stage £200.", 20000],
    ["Fit new radiator £310, the cash price £250.", 25000],
    ["Fit new radiator £310, the cheaper option £250.", 25000],
    ["Fit new radiator £310, the alternative £250.", 25000],
    ["Fit new radiator £310, the other option £250.", 25000],
    ["Fit new radiator £310, the best price £250.", 25000],
    ["Fit new radiator £310, Dave's price £440.", 44000],
    ["Fit new radiator £310, my mate quoted £440.", 44000],
    ["Fit new radiator £310, the other quote £440.", 44000],
    ["Fit new radiator £310, their budget £440.", 44000],
    ["Fit new radiator £310, the customer said £440.", 44000],
    ["Fit new radiator £310, the walls were £440.", 44000],
    ["Fit new radiator £310, the trade price £150.", 15000],
    ["Fit new radiator £310, list price £150.", 15000],
    ["Fit new radiator £310, RRP £150.", 15000],
    ["Fit new radiator £310, the profit £150.", 15000],
    ["Fit new radiator £310, the margin £150.", 15000],
    ["Fit new radiator £310, the markup £150.", 15000],
    ["Fit new radiator £310, the radiator cost me £150.", 15000],
    ["Fit new radiator £310, the hourly rate £40.", 4000],
    ["Fit new radiator £310, the rate £40.", 4000],
    ["Fit new radiator £310, the first hour £40.", 4000],
    ["Fit new radiator £310, the day £250.", 25000],
    ["Fit new radiator £310, the week £250.", 25000],
    ["Fit new radiator £310, the two days £250.", 25000],
    ["Fit new radiator £310, Monday £150.", 15000],
    ["Fit new radiator £310, the morning £150.", 15000],
    ["Skim the bedroom ceiling £260, the ceiling £300.", 30000],
    ["Skim the walls £440, the walls £400.", 40000],
    ["Bathroom refit £4,500, the tiling £800, included in that.", 80000],
    ["Bathroom refit £4,500, the tiling £800, that's part of the four and a half.", 80000],
    ["Fit new radiator £310, the rad itself £150.", 15000],
    ["Fit new radiator £310, the unit £150.", 15000],
    ["Fit new radiator £310, the radiator £150.", 15000],
    ["Fit new radiator £310, the paint £80.", 8000],
    ["Fit new radiator £310, the valves £50.", 5000],
  ] as const)("never saves the second figure as a job: %s", async (text, never) => {
    expect((await savedQuote(text)).lines.map(line => line.total)).not.toContain(never);
  });

  // The 25 stress texts where the first build saved a figure the answer key does not hold: none is saved now.
  const review = JSON.parse(readFileSync(new URL("./sq-st-08-pre-review.v1.json", import.meta.url), "utf8")) as { id: string; text: string; said_pence: number[] }[];
  it("keeps all 25 checked-in stress texts", () => expect(review).toHaveLength(25));
  it.each(review.map(item => [item.id, item] as const))("%s saves no figure outside the answer key", async (_id, item) => {
    const totals = (await savedQuote(item.text)).lines.map(line => line.total).filter((total): total is number => total !== null);
    expect(totals.filter(total => !item.said_pence.includes(total))).toEqual([]);
  });

  // Pre-review #1317 (P1-2): a long run-on row's "Confirm price" question stays inside the 500-character limit.
  it.each([
    "Fit door £200, the walls £440, ",
    "Fit door £200, and the walls £440, ",
    "Skim the walls £440, ",
  ])("never crashes on a long description after: %s", async lead => {
    const text = `${lead}${"with the coving and the picture rail taken back and made good ".repeat(8)}done.`;
    await expect(savedQuote(text)).resolves.toBeDefined();
  });
});

// Pre-review #1317 re-check: the new row's name must be work (a work verb or a known trade noun), and withdrawn,
// free, done or reduced work said after it keeps the row as it was. In each probe only the outside light is priced.
describe("SQ-ST-08 run-on allow-list", () => {
  it.each([
    "Fit new radiator £310, the full job £450. Fit outside light £120.",
    "Fit new radiator £310, the subtotal £450. Fit outside light £120.",
    "Fit new radiator £310, the rest £450. Fit outside light £120.",
    "Fit new radiator £310, the package £450. Fit outside light £120.",
    "Fit new radiator £310, the agreed £450. Fit outside light £120.",
    "Fit new radiator £310, the fixed fee £450. Fit outside light £120.",
    "Fit new radiator £310, the project £450. Fit outside light £120.",
    "Fit new radiator £310, the goodwill gesture £450. Fit outside light £120.",
    "Fit new radiator £310, the freebie £450. Fit outside light £120.",
    "Fit new radiator £310, the revised £450. Fit outside light £120.",
    "Fit new radiator £310, his number £450. Fit outside light £120.",
    "Fit new radiator £310, the standard £450. Fit outside light £120.",
    "New combi boiler £2,400, the Worcester £2,200. Fit outside light £120.",
    "New combi boiler £2,400, a Vaillant £2,600. Fit outside light £120.",
    "New boiler £2,400, the combi £2,200. Fit outside light £120.",
    "Fit new radiator £310, Mrs Jones £250. Fit outside light £120.",
    "Fit new radiator £310, Sarah wants £50. Fit outside light £120.",
    "Fit new radiator £310, the landlord £450. Fit outside light £120.",
    "Fit new radiator £310, the insurer £450. Fit outside light £120.",
    "Fit new radiator £310, the excess £450. Fit outside light £120.",
    "Fit new radiator £310, the grant £450. Fit outside light £120.",
    "Fit new radiator £310, the tab £450. Fit outside light £120.",
    "Fit new radiator £310, the weekend £450. Fit outside light £120.",
    "Fit new radiator £310, the overtime £450. Fit outside light £120.",
    "Fit new radiator £310, the travel time £450. Fit outside light £120.",
    "Fit new radiator £310, January £450. Fit outside light £120.",
    "Fit new radiator £310, tomorrow £450. Fit outside light £120.",
    "Skim the bedroom ceiling £260, ceilings £300. Fit outside light £120.",
    "Fit new radiator £310, the radiators £450. Fit outside light £120.",
    "Fit new radiator £310, the rads £450. Fit outside light £120.",
    "Bathroom refit £4,500, the tiling £800, that's in the price. Fit outside light £120.",
    "Bathroom refit £4,500, the tiling £800, already counted. Fit outside light £120.",
    "Bathroom refit £4,500, the tiling £800, which is in the four and a half. Fit outside light £120.",
    "Bathroom refit £4,500, the tiling alone £800. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, I'll do it for £700. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, they declined. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, not doing that. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, they don't want it. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, free of charge. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, done last time. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, less fifty. Fit outside light £120.",
    "Fit new radiator £310, and power flush the system £450, take fifty off. Fit outside light £120.",
  ])("only the outside light is saved: %s", async text => {
    expect((await savedQuote(text)).lines.map(line => line.total).filter(total => total !== null)).toEqual([12000]);
  });
});
