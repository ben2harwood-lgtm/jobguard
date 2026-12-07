import { readFileSync } from "node:fs";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

// Shared check for the 7 Dec 2026 spoken-quote stress-test regression fixtures (SQ-ST-*).
// Every saved price must be one of the answer key's figures for that quote; an open row or a question is fine.
export type SqStCase = { id: string; text: string; status: "pass" | "open-finding";
  truth: { total_pence: number | null; rate_pence: number | null; also_ok_pence?: number[] }[] };
export const loadSqSt = (file: string) =>
  (JSON.parse(readFileSync(new URL(`./corpus/${file}`, import.meta.url), "utf8")) as { cases: SqStCase[] }).cases;
const sourceId = "00000000-0000-4000-8000-000000000001";
export async function wrongFigures(item: SqStCase): Promise<string[]> {
  const ok = new Set(item.truth.flatMap(t => [t.total_pence, t.rate_pence, ...(t.also_ok_pence ?? [])]).filter((v): v is number => v !== null));
  const proposal = await extractCaptureFixture(sourceId, item.text, "sq-st");
  const reader = readSpokenJob(sourceId, item.text);
  return ([["capture", proposal.lines], ["reader", reader.lines]] as const).flatMap(([name, lines]) => (lines as typeof proposal.lines).flatMap(line => {
    const pence = line.unitPricePence.value;
    if (pence === null) return [];
    const count = Number(line.quantity?.value ?? 1) || 1;
    return ok.has(pence) || ok.has(pence * count) ? [] : [`${name}: ${line.description.value} = ${pence}`];
  }));
}
