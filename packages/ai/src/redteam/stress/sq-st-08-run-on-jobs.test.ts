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
