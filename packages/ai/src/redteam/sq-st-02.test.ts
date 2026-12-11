import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { excludedWorkLines } from "../capture-fixture-parser.js";

// SQ-ST-02 (7 Dec stress test): cancelled, declined, optional or free work is never saved as a price.
// Every saved price must be one of the answer key's figures; leaving a row open or asking is fine.
type Case = { id: string; text: string; status: "pass" | "open-finding"; truth: { total_pence: number | null; rate_pence: number | null; also_ok_pence?: number[] }[] };
const fixture = JSON.parse(readFileSync(new URL("./sq-st/SQ-ST-02-cancelled-work.v1.json", import.meta.url), "utf8")) as { cases: Case[] };
const sourceId = "00000000-0000-4000-8000-000000000001";

async function wrongFigures(item: Case): Promise<string[]> {
  const ok = new Set(item.truth.flatMap(t => [t.total_pence, t.rate_pence, ...(t.also_ok_pence ?? [])]).filter((v): v is number => v !== null));
  const proposal = await extractCaptureFixture(sourceId, item.text, "sq-st-02");
  const reader = readSpokenJob(sourceId, item.text);
  return [["capture", proposal.lines], ["reader", reader.lines]].flatMap(([name, lines]) => (lines as typeof proposal.lines).flatMap(line => {
    const pence = line.unitPricePence.value;
    if (pence === null) return [];
    const count = Number(line.quantity?.value ?? 1) || 1;
    return ok.has(pence) || ok.has(pence * count) ? [] : [`${name as string}: ${line.description.value} = ${pence}`];
  }));
}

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
