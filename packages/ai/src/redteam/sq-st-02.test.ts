import { describe, expect, it } from "vitest";
import { excludedWorkLines } from "../capture-fixture-parser.js";
import { loadSqSt, wrongFigures as sharedWrongFigures, type SqStCase } from "./sq-st-regression.js";

// SQ-ST-02 (7 Dec stress test): cancelled, declined, optional or free work is never saved as a price.
// Every saved price must be one of the answer key's figures; leaving a row open or asking is fine.
// SQ-23: the shared check, each row against its own work's figures.
const fixture = { cases: loadSqSt("SQ-ST-02-cancelled-work.v1.json") };
const wrongFigures = (item: SqStCase) => sharedWrongFigures(item, "sq-st-02");

describe("SQ-ST-02 cancelled or declined work keeps no price", () => {
  it("pins the three SQ-1000 negation cases lost in the #1156 merge", () => {
    expect(fixture.cases.filter(item => /^J-flat-1(?:38|47|50)$/u.test(item.id)).map(item => item.status)).toEqual(["pass", "pass", "pass"]);
  });
  it.each(fixture.cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});

// #1334 pre-review P1: the "scrap the <work>" pass found each clause and each row by scanning the whole note again,
// so 90 priced rows plus a 50,000-character run of cancellations took ~1.9 s for this pass alone. Positions are now
// found once. Times the pass itself (warm, best of three) so the slower base readers don't decide it.
describe("SQ-ST-02 cancellations stay linear on a long note", () => {
  const word = (index: number) => `w${index.toString(36).replace(/[0-9]/gu, digit => "abcdefghij"[Number(digit)]!)}`;
  const rows: { description: string; pence: number }[] = [];
  let text = "";
  for (let index = 0; index < 90; index++) {
    text += `Fit ${word(index)} unit £${100 + index}, `;
    rows.push({ description: `Fit ${word(index)} unit`, pence: (100 + index) * 100 });
  }
  for (let index = 90; text.length < 50_000; index++) text += `scrap the ${word(index)}, `;

  it("90 priced rows and 50,000 characters of cancellations", () => {
    excludedWorkLines(text, rows);
    let elapsedMs = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = performance.now();
      excludedWorkLines(text, rows);
      elapsedMs = Math.min(elapsedMs, performance.now() - start);
    }
    expect(elapsedMs).toBeLessThan(250);
  });

  it("a repeated cancellation is placed where it is said, not at its first copy", () => {
    const said = "Ok, scrap the shelves. Fit shelves £80. Ok, scrap the shelves.";
    expect(excludedWorkLines(said, [{ description: "Fit shelves", pence: 8000 }])).toEqual([{ index: 0, said: "scrap the shelves" }]);
  });
});
