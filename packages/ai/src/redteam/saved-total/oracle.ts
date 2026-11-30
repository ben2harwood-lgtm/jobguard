// SQ-1000: what the builder would see saved. Lines come from the capture application's own entry point
// (`extractCaptureFixture`: the capture parser behind the AI gateway's schema and citation checks), each line total
// is quantity x unit price with the quote's own rounding, and the room or whole-job prices are the ones the review
// offers (Reader A, read the way `saidPrices` in the capture application reads them).
import { calculateNetLine, money, parseQuantity } from "@jobguard/core";
import { extractCaptureFixture } from "../../capture.js";
import { CaptureFixtureError } from "../../capture-fixture-parser.js";
import { readSpokenJob } from "../../context-reader.js";
import { AiGatewayError } from "../../errors.js";
import type { Expected, Offer, SavedTotalCase } from "./cases.js";

export const SOURCE_ID = "00000000-0000-4000-8000-000000000001";
export type Verdict = "exact" | "asks" | "refused" | "lost" | "wrong" | "offered-wrong" | "crash";
export const MONEY_FAULTS: readonly Verdict[] = ["wrong", "offered-wrong", "crash"];

export type Saved = {
  lines: { description: string; quantity: string | null; unitPricePence: number | null; total: number | null }[];
  questions: string[];
  offered: Offer[];
  rooms: string[];
  refused?: string;
  crash?: string;
};

// LATER (desktop review, simplicity): this mirrors apps/web review-pricing lineTotalPence; @jobguard/ai cannot import web code.
function lineTotal(quantity: string | null, unitPricePence: number | null): number | null {
  if (quantity === null || unitPricePence === null) return null;
  try {
    const parsed = parseQuantity(quantity);
    return parsed.scaled <= 0n ? null : calculateNetLine(parsed, money(unitPricePence)).pence;
  } catch { return null; }
}

/** A typed refusal is something the builder sees (the capture is not saved); anything else is a crash. */
const refusal = (error: unknown) => error instanceof CaptureFixtureError || error instanceof AiGatewayError;

export async function saved(text: string): Promise<Saved> {
  let lines: Saved["lines"] = [], questions: string[] = [], refused: string | undefined, crash: string | undefined;
  try {
    const proposal = await extractCaptureFixture(SOURCE_ID, text, "sq-1000");
    lines = proposal.lines.map(line => ({ description: line.description.value, quantity: line.quantity.value,
      unitPricePence: line.unitPricePence.value, total: lineTotal(line.quantity.value, line.unitPricePence.value) }));
    questions = proposal.questions.map(question => question.question.value);
  } catch (error) { if (refusal(error)) refused = String(error); else crash = `capture: ${String(error)}`; }
  let offered: Offer[] = [], rooms: string[] = [];
  try {
    const job = readSpokenJob(SOURCE_ID, text);
    const names = new Map(job.areas.map(area => [area.key, area.kind === "whole_job" ? null : area.name.value]));
    offered = [...job.areaPrices.map(price => ({ room: names.get(price.areaKey) ?? null, pence: price.pence })),
      ...(job.wholeJobPrice ? [{ room: null, pence: job.wholeJobPrice.pence }] : [])];
    rooms = job.areas.filter(area => area.kind !== "whole_job").map(area => area.name.value);
  } catch (error) {
    // The capture application offers no prices when Reader A refuses; an unexpected exception is still a crash.
    if (!refusal(error)) crash = crash ?? `reader: ${String(error)}`;
  }
  return { lines, questions, offered, rooms, ...(refused ? { refused } : {}), ...(crash ? { crash } : {}) };
}

const accepts = (expected: Expected, value: number) => expected !== null
  && (typeof expected === "number" ? expected === value : expected.includes(value));
const first = (expected: Expected) => expected === null ? null : typeof expected === "number" ? expected : expected[0]!;
const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`;
const sameRoom = (a: string | null, b: string | null) => a === null || b === null ? a === b
  : a.toLowerCase().replace(/^the /u, "") === b.toLowerCase().replace(/^the /u, "");
/** How many said amounts an open row stands for: one, or every amount still written in its words. */
const moneyMentions = (words: string) => Math.max(1,
  (words.match(/£\s?\d|\b(?:pounds?|quid)\b/giu) ?? []).length,
  (words.match(/\b(?:for|at|that's|is)\s+(?:£|\d|a\s+(?:hundred|thousand)\b|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b)/giu) ?? []).length);

/** Match each saved priced line to a distinct said job (or a run of neighbouring jobs it combined). */
function match(priced: number[], expected: Expected[]): { unmatchedLines: number[]; used: Set<number> } {
  const used = new Set<number>(), unmatchedLines: number[] = [];
  const free = (i: number) => !used.has(i) && expected[i] !== null;
  for (const value of priced) {
    const hit = expected.findIndex((item, i) => free(i) && accepts(item, value));
    if (hit >= 0) { used.add(hit); continue; }
    // One saved row for two or three neighbouring jobs is a correct total ("a basin and a toilet for £350").
    let combined: number[] | null = null;
    for (let start = 0; start < expected.length && !combined; start++) for (const size of [2, 3]) {
      const run = Array.from({ length: size }, (_, k) => start + k);
      if (run.every(i => i < expected.length && free(i)) && run.reduce((sum, i) => sum + first(expected[i]!)!, 0) === value) { combined = run; break; }
    }
    if (combined) { combined.forEach(i => used.add(i)); continue; }
    unmatchedLines.push(value);
  }
  return { unmatchedLines, used };
}

export type Judgement = { verdict: Verdict; reasons: string[]; warned: boolean; roomMiss: string[] };

export function judge(item: SavedTotalCase, out: Saved): Judgement {
  const roomMiss = (item.rooms ?? []).filter(room => !out.rooms.some(name => sameRoom(name, room)));
  const result = (verdict: Verdict, reasons: string[], warned = false): Judgement => ({ verdict, reasons, warned, roomMiss });
  if (out.crash) return result("crash", [out.crash]);
  if (out.refused) return result("refused", [`capture refused: ${out.refused}`]);
  const reasons: string[] = [];
  const priced = out.lines.map(line => line.total).filter((total): total is number => total !== null);
  const unpriced = out.lines.filter(line => line.total === null);
  const { unmatchedLines, used } = match(priced, item.lines);
  const nulls = item.lines.filter(line => line === null).length;
  const missing = item.lines.map((line, i) => ({ line, i })).filter(({ line, i }) => line !== null && !used.has(i));
  for (const value of unmatchedLines) reasons.push(`saved ${pounds(value)} that was not said for any job`);
  // Offers are checked on their own, by amount AND scope; a stated offer never excuses a saved row.
  const allowed = [...(item.offered ?? [])];
  const badOffer = out.offered.filter(offer => {
    const at = allowed.findIndex(ok => ok.pence === offer.pence && sameRoom(ok.room, offer.room));
    if (at < 0) return true;
    allowed.splice(at, 1);
    return false;
  });
  // A missing job is covered by an offer of its own amount, else it needs its own open row or a question naming
  // its amount. Otherwise pricing the open rows still leaves the quote short.
  const offerCovers = (pence: number) => out.offered.some(offer => offer.pence === pence) && (item.offered ?? []).some(ok => ok.pence === pence);
  const uncovered = missing.filter(({ line }) => !offerCovers(first(line)!));
  const amountQuestions = out.questions.filter(question => /^You said “[^”]*(?:£|\d|pounds?|quid)[^”]*”/iu.test(question)).length;
  const openSlots = unpriced.reduce((sum, line) => sum + moneyMentions(line.description), 0) + amountQuestions;
  const owed = uncovered.length + nulls;
  if (owed > 0 && priced.length + unpriced.length > 0 && unpriced.length === 0)
    reasons.push(`total shows complete but ${owed} said job(s) have no row (${uncovered.map(({ line }) => pounds(first(line)!)).concat(nulls ? [`${nulls} to ask`] : []).join(", ")})`);
  else if (owed > openSlots && out.lines.length > 0)
    reasons.push(`${owed} said job(s) need an open row or a question but only ${openSlots} are open: pricing the open rows still leaves the total short`);
  // A price kept on a policy basis needs the question that tells the builder which basis was kept.
  if (item.ask && priced.length > 0 && !out.questions.some(question => new RegExp(item.ask!, "iu").test(question)))
    reasons.push(`saved a price without the required question /${item.ask}/`);
  const warned = reasons.length > 0 && out.questions.some(question => /kept as the price for the whole line|confirm|check/iu.test(question));
  if (reasons.length) return result("wrong", reasons, warned);
  if (badOffer.length) return result("offered-wrong", badOffer.map(offer => `offers ${pounds(offer.pence)} for ${offer.room ?? "the whole job"}, which was not said as that total`));
  if (out.lines.length === 0 && item.lines.length > 0 && uncovered.length > 0) return result("lost", ["no rows at all for said work"]);
  if (uncovered.length === 0 && unpriced.length === nulls) return result("exact", []);
  return result("asks", [`${unpriced.length} row(s) left open to ask`]);
}
