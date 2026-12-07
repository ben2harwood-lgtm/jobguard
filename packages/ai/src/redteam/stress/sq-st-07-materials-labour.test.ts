import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { savedQuote, type StressCase } from "./saved.js";

// SQ-ST-07: a materials or labour half is never saved as the whole line. When the builder says the whole
// ("so three ninety all in") that figure is the line total; otherwise the line stays open and the builder is asked
// for the whole price. Every case of the 7 Dec stress family f9 is checked in with its transcript and answer:
// 30 confirmed and 6 debatable.
type Case = StressCase & { family: "app_wrong" | "debatable" };
const cases = JSON.parse(readFileSync(new URL("./sq-st-07-materials-labour.v1.json", import.meta.url), "utf8")) as Case[];

describe("SQ-ST-07 materials or labour half (stress family f9)", () => {
  it("keeps all 36 checked-in cases", () => {
    expect(cases.filter(item => item.family === "app_wrong")).toHaveLength(30);
    expect(cases.filter(item => item.family === "debatable")).toHaveLength(6);
  });

  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const got = await savedQuote(item.text);
    const said = new Set(item.truth.flatMap(line => [line.total_pence, ...(line.also_ok_pence ?? [])]).filter(pence => pence !== null));
    const later = item.laterWrong.map(wrong => wrong.pence);
    // No saved figure that is not a line's whole price, except the two another packet owns (named in the fixture).
    const unsaid = got.lines.map(line => line.total).filter((total): total is number => total !== null && !said.has(total));
    expect(unsaid.filter(total => !later.includes(total)), `${item.id}: saved figures that are not a whole price`).toEqual([]);
  });
});

describe("SQ-ST-07 part price rules", () => {
  const read = async (text: string) => {
    const got = await savedQuote(text);
    return { totals: got.lines.map(line => line.total), questions: got.questions.join(" / ") };
  };

  // Each part price is said with an ordinary priced job; only that job keeps a price, and the part line is asked.
  it.each([
    ["Shed supply, armoured cable, materials one hundred and ninety pounds and labour three hundred and twenty. Paint the hall, a hundred pounds.", /whole price/u],
    ["Paint the hall, a hundred pounds. Swap the extractor fan, labour sixty pounds plus a few quid for the fan.", /whole price/u],
    ["Paint the hall, a hundred pounds. Tile the splashback, labour's a hundred and twenty and the adhesive and grout's forty.", /Confirm price: Tile the splashback/u],
    ["Tile the splashback, labour's a hundred and twenty and materials forty. Paint the hall, a hundred pounds.", /Confirm price: Tile the splashback/u],
    ["Paint the hall, a hundred pounds. Tile the splashback, labour £250, materials £140, comes to £390.", /Confirm price: Tile the splashback/u],
    ["Paint the hall, a hundred pounds. Tile the splashback, labour a hundred and twenty and materials forty, so a hundred and sixty but I'll knock ten off.", /./u],
  ] as const)("never saves a part as the whole line: %s", async (text, asked) => {
    const got = await read(text);
    expect(got.totals.filter(total => total !== null)).toEqual([10000]);
    expect(got.questions).toMatch(asked);
  });

  it.each([
    ["Fit the architrave, labour only, £120. Paint the hall, a hundred pounds.", 12000],
    ["Supply and fit the radiator, £300. Paint the hall, a hundred pounds.", 30000],
  ] as const)("keeps a single whole price: %s", async (text, pence) => {
    expect((await read(text)).totals).toContain(pence);
  });
});
