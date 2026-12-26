import { readFileSync } from "node:fs";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

// Shared check for the 7 Dec 2026 spoken-quote stress-test regression fixtures (SQ-ST-*).
// Every saved price must be one of the answer key's figures for that row's own work; an open row or a question is fine.
// SQ-23: a row is matched to the key's rows by their "work" word. A row naming one or more keyed works may only carry
// those works' figures (a £490 fascia price on the roof row is wrong, though £490 is in the quote). A row naming no keyed
// work is checked against the whole quote's figures, as before, so the check is never weaker than the pooled one.
export type SqStCase = { id: string; text: string; status: "pass" | "open-finding";
  truth: { work?: string; total_pence: number | null; rate_pence: number | null; also_ok_pence?: number[] }[] };
export const loadSqSt = (file: string) =>
  (JSON.parse(readFileSync(new URL(`./sq-st/${file}`, import.meta.url), "utf8")) as { cases: SqStCase[] }).cases;
const sourceId = "00000000-0000-4000-8000-000000000001";
const figures = (rows: SqStCase["truth"]) =>
  new Set(rows.flatMap(t => [t.total_pence, t.rate_pence, ...(t.also_ok_pence ?? [])]).filter((v): v is number => v !== null));
const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
/** A word's singular and plural readings: "gates" -> gates, gate, gat; "boxes" -> boxes, boxe, box. */
const forms = (word: string) => [word, ...(word.endsWith("s") ? [word.slice(0, -1)] : []), ...(word.endsWith("es") ? [word.slice(0, -2)] : [])];
/** The key's rows whose work word is in this row's description (plural or singular, any case). */
export function keyedRows(item: SqStCase, description: string): SqStCase["truth"] {
  const said = new Set(words(description).flatMap(forms));
  return item.truth.filter(t => t.work !== undefined && words(t.work).every(w => forms(w).some(form => said.has(form))));
}
/** Whether a saved row's price (or price times quantity) is one of its own work's figures, or the whole quote's. */
export function figureFits(item: SqStCase, description: string, pence: number, count = 1): boolean {
  const own = keyedRows(item, description);
  const ok = figures(own.length ? own : item.truth);
  return ok.has(pence) || ok.has(pence * count);
}
export async function wrongFigures(item: SqStCase, fixtureId = "sq-st"): Promise<string[]> {
  const proposal = await extractCaptureFixture(sourceId, item.text, fixtureId);
  const reader = readSpokenJob(sourceId, item.text);
  return ([["capture", proposal.lines], ["reader", reader.lines]] as const).flatMap(([name, lines]) => (lines as typeof proposal.lines).flatMap(line => {
    const pence = line.unitPricePence.value;
    if (pence === null) return [];
    const count = Number(line.quantity?.value ?? 1) || 1;
    return figureFits(item, line.description.value, pence, count) ? [] : [`${name}: ${line.description.value} = ${pence}`];
  }));
}
