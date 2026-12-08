// SQ-ST stress regressions: what the builder would see saved, read the way the capture application saves it
// (`extractCaptureFixture` lines, quantity x unit price with the quote's own rounding) and the whole-job price
// Reader A offers. Kept small on purpose; the SQ-1000 oracle (#1160) judges the same thing in more detail.
import { calculateNetLine, money, parseQuantity } from "@jobguard/core";
import { extractCaptureFixture } from "../../capture.js";
import { readSpokenJob } from "../../context-reader.js";

const SOURCE_ID = "00000000-0000-4000-8000-000000000001";

export type StressLine = { work: string; total_pence: number | null; also_ok_pence?: number[] };
export type StressCase = {
  id: string; text: string; truth: StressLine[];
  /** The packet that owns what is still wrong on this case; SQ-ST-06 cases must be fully right or open. */
  owner: string;
  /** Saved figures that are not a said line total today, each owned by a later packet (never a number misreading). */
  laterWrong: { pence: number; owner: string; why: string }[];
  /** Figures a misread spoken number produced before SQ-ST-06: never saved again, on any row. */
  neverSaved: number[];
  /** Rows that must now be saved exactly: description words and pence. */
  rows?: { words: string; pence: number }[];
  why: string;
};

function lineTotal(quantity: string | null, unitPricePence: number | null): number | null {
  if (quantity === null || unitPricePence === null) return null;
  try {
    const parsed = parseQuantity(quantity);
    return parsed.scaled <= 0n ? null : calculateNetLine(parsed, money(unitPricePence)).pence;
  } catch { return null; }
}

export async function savedQuote(text: string) {
  const proposal = await extractCaptureFixture(SOURCE_ID, text, "sq-st");
  const lines = proposal.lines.map(line => ({ description: line.description.value, total: lineTotal(line.quantity.value, line.unitPricePence.value) }));
  const job = readSpokenJob(SOURCE_ID, text);
  return { lines, questions: proposal.questions.map(question => question.question.value), wholeJobPence: job.wholeJobPrice?.pence ?? null };
}
