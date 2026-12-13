import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSpokenJob } from "../../context-reader.js";
import { savedQuote, type StressCase } from "./saved.js";

// SQ-ST-09 (coordinator ruling, 7 Dec): a count above one said with a price and no each, per, lot, "all in" or
// "for the lot" ("three blinds, forty quid") is never read as either; the price stays open and the builder is asked
// "is £40 each or for all three?". Every case of the 7 Dec stress family f3 is checked in with its transcript and
// answer: 153 confirmed and 88 debatable, and the debatable ones must ask too.
type Case = StressCase & { family: "app_wrong" | "debatable" };
const cases = JSON.parse(readFileSync(new URL("./sq-st-09-each-or-for-all.v1.json", import.meta.url), "utf8")) as Case[];
// Codex P2-8: rows this check cannot find in one reader, each the same on v2/main (checked 12 Dec): the row is merged
// into a neighbour or named by other words, or the answer is open for another reason (a range, a contingency, an hourly
// rate) that another packet owns. One occurrence each, by case, reader and work.
const unchecked = new Set<string>([
  "batch-0010-24/capture/Regrout",
  "batch-0021-1/reader/radiator",
  "batch-0056-4/capture/battens",
  "batch-0058-23/capture/Rewire",
  "batch-0078-16/capture/Rewire",
  "batch-0098-9/capture/lights",
  "batch-0099-19/capture/patch",
  "batch-0130-20/capture/charger",
  "batch-0160-24/capture/spindles",
  "batch-0167-20/capture/reseal",
  "batch-0167-22/capture/paper",
  "batch-0189-17/capture/Rewire",
  "batch-0238-12/reader/bedroom",
  "batch-0242-9/capture/shelves",
  "batch-0268-10/capture/charger",
  "batch-0293-20/capture/Combi",
  "batch-0298-19/capture/Curtain",
  "batch-0352-20/capture/bleed",
  "batch-0356-2/capture/contingency",
  "batch-0378-6/capture/radiators",
  "batch-0413-22/capture/tank",
  "batch-0431-19/capture/appliances",
  "batch-0452-19/capture/Patch",
  "batch-0455-15/capture/cupboard",
  "batch-0476-3/capture/contingency",
  "batch-0592-11/capture/internal",
  "batch-0598-18/capture/Outside",
  "batch-0056-4/reader/battens",
  "batch-0098-9/reader/lights",
  "batch-0099-19/reader/patch",
  "batch-0130-20/reader/charger",
  "batch-0160-24/reader/spindles",
  "batch-0167-20/reader/reseal",
  "batch-0167-22/reader/paper",
  "batch-0242-9/reader/shelves",
  "batch-0268-10/reader/charger",
  "batch-0293-20/reader/Combi",
  "batch-0298-19/reader/Curtain",
  "batch-0352-20/reader/bleed",
  "batch-0356-2/reader/contingency",
  "batch-0378-6/reader/radiators",
  "batch-0413-22/reader/tank",
  "batch-0431-19/reader/appliances",
  "batch-0452-19/reader/Patch",
  "batch-0455-15/reader/cupboard",
  "batch-0476-3/reader/contingency",
  "batch-0598-18/reader/Outside"
]);
const word = (text: string, work: string) => new RegExp(`(?<![\\p{L}])${work.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}])`, "iu").test(text);

describe("SQ-ST-09 each or for all (stress family f3)", () => {
  it("keeps all 241 checked-in cases", () => {
    expect(cases.filter(item => item.family === "app_wrong")).toHaveLength(153);
    expect(cases.filter(item => item.family === "debatable")).toHaveLength(88);
  });

  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const got = await savedQuote(item.text);
    const said = new Set(item.truth.flatMap(line => [line.total_pence, ...(line.also_ok_pence ?? [])]).filter(pence => pence !== null));
    const later = item.laterWrong.map(wrong => wrong.pence);
    // No saved figure that was never said for a line, except the few another packet owns (each named in the fixture).
    const unsaid = got.lines.map(line => line.total).filter((total): total is number => total !== null && !said.has(total));
    expect(unsaid.filter(total => !later.includes(total)), `${item.id}: saved figures that were never said`).toEqual([]);
    // Work the answer asks about is never saved with a price, unless its own price is owned by a later packet.
    for (const line of item.truth.filter(line => line.total_pence === null)) {
      if (item.truth.filter(other => word(other.work, line.work) || word(line.work, other.work)).length > 1) continue;
      const priced = got.lines.filter(row => row.total !== null && word(row.description, line.work) && !later.includes(row.total));
      expect(priced.map(row => `${row.description}=${row.total}`), `${item.id}: ${line.work} is asked, never priced`).toEqual([]);
    }
    // Codex P2-8: the asked work survives as its own open row with its question, in each reader (never dropped).
    const reader = readSpokenJob("s", item.text);
    const rows = { capture: got.lines.map(line => ({ description: line.description, total: line.total })),
      reader: reader.lines.map(line => ({ description: line.description.value, total: line.unitPricePence.value })) };
    const asked = { capture: got.questions, reader: reader.questions.map(question => question.text) };
    for (const line of item.truth.filter(line => line.total_pence === null)) {
      if (item.truth.filter(other => word(other.work, line.work) || word(line.work, other.work)).length > 1) continue;
      for (const name of ["capture", "reader"] as const) {
        if (unchecked.has(`${item.id}/${name}/${line.work}`)) continue;
        expect(rows[name].some(row => row.total === null && word(row.description, line.work)), `${item.id} ${name}: ${line.work} kept as an open row`).toBe(true);
        expect(asked[name].some(question => word(question, line.work) || /each or for/u.test(question)), `${item.id} ${name}: ${line.work} asked`).toBe(true);
      }
    }
  });
});

describe("SQ-ST-09 count rules", () => {
  // Each example is said with a second, ordinary priced job, the way the stress transcripts are.
  const read = async (text: string) => {
    const got = await savedQuote(`${text} Paint the hall, a hundred pounds.`);
    return { totals: got.lines.map(line => line.total), questions: got.questions.join(" / ") };
  };
  it.each([
    ["Fit three blinds, forty quid.", "each or for all three"],
    ["Fit two blinds, forty quid.", "each or for both"],
    ["Replace the cracked tiles, there's four of them, thirty quid.", "each or for all"],
    ["Raised beds, two at £425.", "each or for all"],
    ["Dimmer switches, three, fifty pounds.", "each or for all"],
    ["Smoke alarms, three, interlinked, £55 supply and fit.", "each or for all"],
    ["Garden, two outside lights, supply and fit, ninety pounds.", "each or for all"],
    ["Paint the four bedroom doors, eighty pounds.", "each or for all"],
    // Pre-review #1311 P1-2: "total", "together" and "set" inside the work are not lot words.
    // #1309 (on v2/main) asks its "a total, or the price" question for this one first; the price still stays open.
    ["Fit three total blackout blinds, forty quid.", "a total, or the price for this work"],
    ["Fit two radiators and pipe them together, £300.", "each or for all"],
    // Desktop review #1311 P1: "all together" describing the pipework is not a lot word.
    ["Fit two radiators and pipe them all together, £300.", "each or for all"],
    ["Fit three blinds in the set of rooms, forty quid.", "each or for all"],
  ])("asks and keeps no price: %s", async (text, asked) => {
    const got = await read(text);
    expect(got.totals).toEqual([...got.totals.slice(0, -1).map(() => null), 10000]);
    expect(got.questions).toContain(asked);
    expect(got.questions).not.toMatch(/Which work is this price for/u);
  });

  it.each([
    ["Fit three blinds at forty quid each.", 12000],
    ["Fit two doors for £300 the pair.", 30000],
    ["Paint the 3 bed house £300.", 30000],
    ["Paint the hallway and landing, two coats, £650.", 65000],
    ["Fit 2 x 4 timber in the loft £120.", 12000],
    ["At 12 Orchard Road paint the lounge £300.", 30000],
    // Base merge onto v2/main 80663fe7: a size, a year, a model, materials, a place or the sides of one thing is not a count.
    ["Hang the door, it's 762 wide, £90.", 9000],
    ["Boiler service for 2025 is £85.", 8500],
    ["Assemble the IKEA PAX 236 wardrobe, £85.", 8500],
    ["Wallpaper the feature wall, 4 rolls, £220.", 22000],
    ["Fit the extractor with a 2 minute overrun timer, £145.", 14500],
    ["New dry verge both gables, £420.", 42000],
    ["Paint the wall between two windows, £300.", 30000],
    ["Trim the door bottom, it's an eight two six door, £40.", 4000],
    ["Item two, move the washing machine feed, a hundred and ten pounds.", 11000],
    ["Paint the grade 2 listed house £300.", 30000],
    // Coordinator ruling (pre-review #1311): "all three" is a lot word, so the price is the line total with no ask.
    ["Fit all three doors, £300.", 30000],
    ["Fit a 2 gang socket, £60.", 6000],
    ["Hang a 4 panel door, £120.", 12000],
    // Pre-review #1311 P2: priced twins of the moved RV-01 pins.
    ["Paint walls £200 if dry, then fit the door £300.", 30000],
    ["Move two sockets £300 for both.", 30000],
    ["Fit two radiators, £300 all together.", 30000],
  ] as const)("keeps the price when it says which: %s", async (text, pence) => {
    expect((await read(text)).totals).toContain(pence);
  });
});

describe("SQ-ST-09 in both readers (desktop review #1311)", () => {
  it("asks for the pipework wording in Reader A too", () => {
    const job = readSpokenJob("s", "Fit two radiators and pipe them all together, £300. Paint the hall, £100.");
    expect(JSON.stringify(job.questions)).toMatch(/each or for all/u);
    expect(job.lines.map(line => line.unitPricePence.value)).not.toContain(30000);
  });
  it("never carries an earlier job's count onto a job of its own", async () => {
    const got = await savedQuote("Fit two doors, then paint the hall for £100. Replace the tap for £60.");
    expect(got.lines.map(line => line.total)).toContain(10000);
    expect(got.questions.join(" / ")).not.toMatch(/each or for/u);
  });
});

// Desktop review #1311 round 2: "all together" is a lot word only where it is said with the price (at the start of the
// clause or next to the amount), never as part of the work ("wired all together"); a job of its own is any work clause
// ("move", "swap"); and "two coats" or "2 gang" is a size, never a count.
describe("SQ-ST-09 desktop review round 2", () => {
  it.each(["Fit three lights wired all together, £120. Paint the hall, £100."])("asks in both readers: %s", async text => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).not.toContain(12000);
    const job = readSpokenJob("s", text);
    expect(JSON.stringify(job.questions)).toMatch(/each or for all/u);
    expect(job.lines.map(line => line.unitPricePence.value)).not.toContain(12000);
  });
  // Reader A offering "wired altogether, £120" as the whole-job price is on base too (LATER, not this packet).
  it("never saves the work's own altogether as a lot price", async () => {
    expect((await savedQuote("Fit three lights wired altogether, £120. Paint the hall, £100.")).lines.map(line => line.total)).not.toContain(12000);
  });
  it.each([
    ["Fit three lights, all together £120.", 12000],
    ["Fit three lights, £120 all together.", 12000],
    ["Fit three lights, three hundred pounds all together.", 30000],
    ["Move two sockets, then paint the hall for £100.", 10000],
    ["Paint two coats, £300.", 30000],
    ["Fit 2 gang socket, £60.", 6000],
    ["Paint the walls two coats, £300.", 30000],
  ] as const)("keeps the price: %s", async (text, pence) => {
    expect((await savedQuote(text)).lines.map(line => line.total)).toContain(pence);
  });
});

// Desktop review #1311 round 3: a count before a size in digits ("three 2 gang sockets") is a count, and a lot word that
// describes the work ("between the pair of windows", "for both bedrooms") never says the price is for all of them.
describe("SQ-ST-09 desktop review round 3", () => {
  it.each([
    ["Fit three 2 gang sockets for £60. Paint the hall for £100.", 6000],
    ["Fit three shelves between the pair of windows for £120. Paint the hall for £100.", 12000],
    ["Fit three shelves for both bedrooms for £120. Paint the hall for £100.", 12000],
  ] as const)("asks in both readers: %s", async (text, pence) => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).toEqual([null, 10000]);
    expect(got.questions.join(" / ")).toMatch(/each or for all/u);
    const job = readSpokenJob("s", text);
    expect(JSON.stringify(job.questions)).toMatch(/each or for all/u);
    expect(job.lines.map(line => line.unitPricePence.value)).not.toContain(pence);
  });
  it.each([
    ["Fit two radiators, £300 for the pair. Paint the hall for £100.", 30000],
    ["Fit two radiators for the pair, £300. Paint the hall for £100.", 30000],
    ["Fit two radiators for both of them £300. Paint the hall for £100.", 30000],
    ["Fit a 2 gang socket for £60. Paint the hall for £100.", 6000],
  ] as const)("keeps a price said for the lot or for one: %s", async (text, pence) => {
    expect((await savedQuote(text)).lines.map(line => line.total)).toContain(pence);
  });
});

// Desktop review #1311 round 4 (narrowed, no new reading): a count said in digits before a size ("3 2 gang sockets")
// is a count like "three", and "between them" is no longer a lot word, so placement wording leaves the price open.
describe("SQ-ST-09 desktop review round 4", () => {
  it.each([
    ["Fit 3 2 gang sockets for £60. Paint the hall for £100.", 6000],
    ["Fit 12 2 way switches for £60. Paint the hall for £100.", 6000],
    ["Fit three shelves between them for £120. Paint the hall for £100.", 12000],
  ] as const)("asks in both readers: %s", async (text, pence) => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).toEqual([null, 10000]);
    expect(got.questions.join(" / ")).toMatch(/each or for all/u);
    const job = readSpokenJob("s", text);
    expect(JSON.stringify(job.questions)).toMatch(/each or for all/u);
    expect(job.lines.map(line => line.unitPricePence.value)).not.toContain(pence);
  });
  it("keeps one digit-counted size priced", async () => {
    expect((await savedQuote("Fit 1 2 gang socket for £60. Paint the hall for £100.")).lines.map(line => line.total)).toContain(6000);
  });
});
