import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { savedQuote, type StressCase } from "./saved.js";
import { extractCaptureFixture } from "../../capture.js";

// SQ-ST-07: a materials or labour half is never saved as the whole line. The line stays open and the builder is asked
// for the whole price, also when a whole is said after the parts ("so £160"): which work that covers is confirmed by
// the builder (desktop review round 7, narrowed). Every case of the 7 Dec stress family f9 is checked in with its transcript and answer:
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

  // Pre-review #1314 P1-1: a job said next to another job's parts keeps its own price, never their whole.
  it.each([
    ["Bathroom tiling, labour £600, materials £200, total £800, then paint the landing £150.", 15000],
    ["Tile the splashback labour £120 materials £40 so £160 and fit outside light £120", 12000],
    ["Fit outside light £120 and tile the splashback labour £120 materials £40 so £160", 12000],
    ["Tile the splashback, labour £120 and materials £40, so £160, and the hall paint's £90.", 9000],
    ["Paint kitchen labour £300 and materials £200 so £500 total and paint the hall £400 total", 40000],
    ["Fit new toilet £150, fit outside light £120, so £270 together, labour £200 materials £70.", 15000],
    ["Fit new toilet £150, fit outside light £120, plus labour £200 for the bathroom, so £470 all in.", 15000],
  ] as const)("never moves a stated whole onto another job: %s", async (text, pence) => {
    const got = await read(text);
    expect(got.totals).toContain(pence);
    for (const whole of [80000, 16000, 50000, 27000, 47000]) expect(got.totals).not.toContain(whole);
  });

  // Desktop review #1314: a counted row, a qualified whole and a correction inside the parts all stay open.
  it.each([
    "Paint the kitchen labour £120, paint's £40, so £160 minimum. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, sorry £50. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £160 a day. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £160 if they want gloss. Paint the hall, a hundred pounds.",
  ])("leaves the parts open: %s", async text => {
    expect((await read(text)).totals).toEqual([null, null, 10000]);
  });

  it("never multiplies a stated whole by a row's own count", async () => {
    const got = await savedQuote("Paint two doors at £50 each, paint's £20, so £120. Paint the hall, a hundred pounds.");
    expect(got.lines.map(line => line.total)).not.toContain(24000);
    expect(got.lines.map(line => line.total)).toContain(10000);
    expect(got.lines.find(line => /paint's/u.test(line.description))?.total ?? null).toBeNull();
  });

  // Desktop review #1314 round 7, narrowed: a whole said after the parts is not promoted either; the builder confirms it.
  it("leaves a stated whole after the parts open and asks", async () => {
    const got = await read("Paint the kitchen labour £120, paint's £40, so £160. Paint the hall, a hundred pounds.");
    expect(got.totals).toEqual([null, null, 10000]);
  });

  it.each([
    ["Fit the architrave, labour only, £120. Paint the hall, a hundred pounds.", 12000],
    ["Supply and fit the radiator, £300. Paint the hall, a hundred pounds.", 30000],
  ] as const)("keeps a single whole price: %s", async (text, pence) => {
    expect((await read(text)).totals).toContain(pence);
  });
});

// Desktop review #1314 round 2: a whole said with VAT is gross, so it stays open and asked; a clause led by a work verb
// ("and fit the radiator £300") is a job of its own and keeps its price next to another job's parts.
describe("SQ-ST-07 desktop review round 2", () => {
  const totals = async (text: string) => (await savedQuote(text)).lines.map(line => line.total);
  it.each([
    "Paint the kitchen labour £120, paint's £40, with VAT it comes to £192. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £160 including VAT. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, inc VAT that's £192. Paint the hall, a hundred pounds.",
  ])("never saves a VAT-inclusive whole as the net price: %s", async text => {
    expect(await totals(text)).toEqual([null, null, 10000]);
  });
  it.each([
    "Paint the kitchen labour £120, paint's £40, so £160 and fit the radiator £300.",
    "Paint the kitchen labour £120, paint's £40, so £160 and then fit the radiator £300.",
  ])("keeps the adjacent job's own price: %s", async text => {
    expect(await totals(text)).toEqual([null, null, 30000]);
  });
});

// Desktop review #1314 round 3: "inc. VAT" and "V.A.T." are not sentence ends, so the gross check sees them; a balance,
// outstanding or remaining amount is never the work's whole.
describe("SQ-ST-07 desktop review round 3", () => {
  it.each([
    "Paint the kitchen labour £120, paint's £40, so £160 inc. VAT. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £160 including V.A.T. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £160 incl. VAT. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £150 balance. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so the balance is £150. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £150 outstanding. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, so £150 left to pay. Paint the hall, a hundred pounds.",
  ])("leaves the line open: %s", async text => {
    expect((await savedQuote(text)).lines.map(line => line.total)).toEqual([null, null, 10000]);
  });
});

// Desktop review #1314 round 4, narrowed: a deposit or payment said before a "so" figure makes it a staged payment,
// never the whole; and a long part-price note still opens the draft (its question fits the 500-character limit).
describe("SQ-ST-07 desktop review round 4", () => {
  it.each([
    "Paint the kitchen labour £120, paint's £40, deposit £10, so £150 on completion. Paint the hall, a hundred pounds.",
    "Paint the kitchen labour £120, paint's £40, they've paid £10, so £150. Paint the hall, a hundred pounds.",
  ])("never promotes a staged payment: %s", async text => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).not.toContain(15000);
    expect(got.lines.map(line => line.total)).toContain(10000);
  });
  it("opens a long part-price note with every question in the limit", async () => {
    const spec = "with the walls washed down, every crack filled and sanded, the woodwork keyed and undercoated, the ceiling cut in, "
      + "the radiators masked, the sockets and switches taped up, the floor sheeted wall to wall";
    const text = `Paint the kitchen and the back hall ${spec} ${spec}, labour £520 and paint's £140 ${spec} ${spec}.`;
    const proposal = await extractCaptureFixture("s", text, "sq-st-07-long");
    expect(proposal.lines.length).toBeGreaterThan(0);
    for (const question of proposal.questions) expect(question.question.value.length).toBeLessThanOrEqual(500);
    expect(proposal.questions.some(question => /said in parts/u.test(question.question.value))).toBe(true);
  });
});

// Desktop review #1314 round 5: a figure said for more than this work is never promoted to its whole.
describe("SQ-ST-07 desktop review round 5", () => {
  it.each([
    "Paint the hall £340. Paint the kitchen labour £120, paint’s £40, so £500 for both rooms.",
    "Paint the hall £340. Paint the kitchen labour £120, paint’s £40, so £500 for the whole house.",
    // Round 6: the wider scope said before the figure.
    "Paint the hall £340. Paint the kitchen labour £120, paint’s £40, so for both rooms it comes to £500.",
  ])("never promotes a total for more work: %s", async text => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).not.toContain(50000);
    expect(got.lines.map(line => line.total)).toContain(34000);
  });
  it("keeps a parts question with emoji inside the 500-unit limit", async () => {
    const text = `Paint the kitchen ${"🔨".repeat(180)} labour £120, paint’s £40, so £160 minimum.`;
    const proposal = await extractCaptureFixture("s", text, "sq-st-07-emoji");
    for (const question of proposal.questions) expect(question.question.value.length).toBeLessThanOrEqual(500);
    expect(proposal.lines.map(line => line.unitPricePence.value)).not.toContain(16000);
  });
});

// Desktop review #1314 round 7: a named multi-room total never becomes one line's price.
describe("SQ-ST-07 desktop review round 7", () => {
  it("never promotes a total naming other work", async () => {
    const got = await savedQuote("Paint the hall £340. Paint the kitchen labour £120, paint’s £40, so for the kitchen and hall it comes to £500.");
    expect(got.lines.map(line => line.total)).not.toContain(50000);
    expect(got.lines.map(line => line.total)).toContain(34000);
  });
});

// #1314 after-merge desktop Codex at 4fbe11c (7636222462): the P1 cases. Each work's part price is never kept as its
// whole; the other work keeps its own price.
describe("SQ-ST-07 after-merge review", () => {
  const read = async (text: string) => {
    const got = await savedQuote(text);
    return { lines: got.lines.map(line => [line.description, line.total] as const), questions: got.questions.join(" / ") };
  };
  it("P1-1: customer details before the parts do not hide them", async () => {
    const got = await read("Paint walls for Mr Example at 9 Notreal Road, labour £200 and materials forty; woodwork in gloss £90.");
    expect(got.lines.map(([, total]) => total)).not.toContain(20000);
    expect(got.lines.map(([, total]) => total)).toContain(9000);
    expect(got.questions).toMatch(/said in parts/u);
  });
  it.each([
    ["P1-2: a small part figure counts", "Fit the extractor fan, labour sixty quid, fan's fifteen. Paint the hall, a hundred pounds.", 6000],
    ["P1-3: a material said in its own clause stays with its work", "Paint the kitchen, labour one hundred and twenty, paint's £40. Paint the hall, a hundred pounds.", 12000],
  ] as const)("%s", async (_name, text, half) => {
    const got = await read(text);
    const totals = got.lines.map(([, total]) => total);
    expect(totals).not.toContain(half);
    // #1403 desktop Codex P3: each case's own material price (£15 for the fan, £40 for the paint) is never saved alone.
    expect(totals).not.toContain(text.includes("fan's fifteen") ? 1500 : 4000);
    expect(totals).toContain(10000);
    expect(got.lines.some(([description, total]) => total === null && /extractor fan|Paint the kitchen/iu.test(description))).toBe(true);
    expect(got.questions).toMatch(/said in parts/u);
  });
  it("P1-4: a supply price and a fitting price for one thing are never one of them alone", async () => {
    const got = await read("TV bracket, I'll supply the bracket, thirty quid, and fit it for forty, so seventy. Paint the hall, a hundred pounds.");
    const totals = got.lines.map(([, total]) => total);
    expect(totals).not.toContain(3000);
    expect(totals).not.toContain(4000);
    expect(totals).toContain(10000);
    // #1403 desktop Codex P3: the builder is asked for the bracket's whole price.
    expect(got.questions).toMatch(/whole price/u);
  });
});

// #1403 desktop Codex round 1 (7642058770). Each work's part price is never kept as its whole, an independent job keeps
// its price, and a house number or a duration is not a price.
describe("SQ-ST-07 after-merge review round 1", () => {
  const read = async (text: string) => {
    const got = await savedQuote(text);
    return { totals: got.lines.map(line => line.total), questions: got.questions.join(" / ") };
  };
  it.each([
    ["P1-1: a multiword supply item with 'for'", "Supply the TV bracket for thirty quid and fit it for forty, so seventy. Paint the hall, a hundred pounds.", [3000, 4000]],
    ["P1-2: an unpriced supply clause before the fitting price", "Supply the bracket, thirty and fit it for £40. Paint the hall, a hundred pounds.", [3000, 4000]],
    ["P1-2: the fitting price before the supply price", "Fit the bracket for £40 and supply it for thirty quid. Paint the hall, a hundred pounds.", [3000, 4000]],
    ["P1-3: a small material figure after plus", "Fit the extractor fan, labour sixty quid plus fifteen for the fan. Paint the hall, a hundred pounds.", [6000, 1500]],
    ["P1-4: a scope qualifier on the labour", "Paint the kitchen, labour one hundred and twenty for the walls, paint's £40. Paint the hall, a hundred pounds.", [12000, 4000]],
  ] as const)("%s", async (_name, text, halves) => {
    const got = await read(text);
    for (const half of halves) expect(got.totals, `${half}`).not.toContain(half);
    expect(got.totals).toContain(10000);
    expect(got.questions).toMatch(/whole price/u);
  });
  it.each([
    ["P2-5: an independent fitting job keeps its price", "Paint the kitchen labour £120 and fit that radiator for £300.", 30000],
    ["P2-6: a house number is not a price", "Paint walls for Mr Example at 9 Notreal Road, labour £200; woodwork in gloss £90.", 20000],
    ["P2-7: a duration is not a price", "Fit the extractor fan, labour two hours for £60. Paint the hall, a hundred pounds.", 6000],
  ] as const)("%s", async (_name, text, kept) => {
    expect((await read(text)).totals).toContain(kept);
  });
});
