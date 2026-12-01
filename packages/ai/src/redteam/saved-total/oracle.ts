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
export type Verdict = "exact" | "asks" | "refused" | "refused-unexpectedly" | "lost" | "wrong" | "offered-wrong" | "crash";
/** Every verdict that fails a case. A refusal is allowed only where the case expects that refusal: otherwise a gateway
 * regression that refuses every transcript would leave both suites green. */
export const MONEY_FAULTS: readonly Verdict[] = ["wrong", "offered-wrong", "crash", "refused-unexpectedly"];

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
const names = (text: string, work: string | null | undefined) => work != null && text.toLowerCase().includes(work.toLowerCase());

type Line = Saved["lines"][number];
/** A row whose quantity is open but whose each-price is kept, with a question asking how many of it. */
const askedHowMany = (line: Line, questions: string[]) => line.total === null && line.unitPricePence !== null
  && questions.some(question => /how many|quantity/iu.test(question) && question.includes(line.description));
/** The money a saved row carries. A row with a unit price but no usable quantity still holds that price (the builder
 * types a quantity, usually 1, and the price stands), unless the reader asks how many of it. */
const rowMoney = (line: Line, questions: string[]) => line.total ?? (askedHowMany(line, questions) ? null : line.unitPricePence);

/** Match each saved priced row to a distinct said job (or a run of neighbouring jobs it combined). With `works`, a row
 * matches a job only when its description names that job's work, so a said total or a swapped price never passes. */
function match(priced: { value: number; description: string }[], expected: Expected[], works: readonly (string | null)[] | undefined) {
  const used = new Set<number>(), unmatchedLines: number[] = [];
  const free = (i: number) => !used.has(i) && expected[i] !== null;
  const about = (description: string, i: number) => !works || names(description, works[i]);
  for (const { value, description } of priced) {
    const hit = expected.findIndex((item, i) => free(i) && accepts(item, value) && about(description, i));
    if (hit >= 0) { used.add(hit); continue; }
    // One saved row for two or three neighbouring jobs is a correct total ("a basin and a toilet for £350"), when the row names every job it combined.
    let combined: number[] | null = null;
    for (let start = 0; start < expected.length && !combined; start++) for (const size of [2, 3]) {
      const run = Array.from({ length: size }, (_, k) => start + k);
      if (run.every(i => i < expected.length && free(i) && about(description, i)) && run.reduce((sum, i) => sum + first(expected[i]!)!, 0) === value) { combined = run; break; }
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
  if (out.refused) return item.refuse && new RegExp(item.refuse, "u").test(out.refused) ? result("refused", [`capture refused: ${out.refused}`])
    : result("refused-unexpectedly", [`capture refused a quote it should read: ${out.refused}`]);
  const reasons: string[] = [];
  const priced = out.lines.filter(line => rowMoney(line, out.questions) !== null).map(line => ({ value: rowMoney(line, out.questions)!, description: line.description }));
  const unpriced = out.lines.filter(line => rowMoney(line, out.questions) === null);
  const { unmatchedLines, used } = match(priced, item.lines, item.works);
  for (const value of unmatchedLines) reasons.push(`saved ${pounds(value)} that was not said for ${item.works ? "the work it names" : "any job"}`);
  // Offers are checked on their own, by amount AND scope; an offer never stands in for a saved row.
  const allowed = [...(item.offered ?? [])];
  const badOffer = out.offered.filter(offer => {
    const at = allowed.findIndex(ok => ok.pence === offer.pence && sameRoom(ok.room, offer.room));
    if (at < 0) return true;
    allowed.splice(at, 1);
    return false;
  });
  // Every said job without a matching row (and every job that must be asked) needs its own open evidence: an open row
  // or a question. With `works` the evidence must name that job's work; without, a question must quote an amount.
  // Each open row holds as many jobs as amounts left in its words, each question one, and evidence is used once.
  // A line that must be asked (null) needs a row whose price is open: a kept each-price never stands for it.
  const owed = item.lines.map((line, i) => ({ line, i })).filter(({ line, i }) => line === null || !used.has(i));
  const evidence = [...unpriced.map(line => ({ text: line.description, room: moneyMentions(line.description), kept: line.unitPricePence !== null })),
    ...out.questions.filter(question => item.works || /^You said “[^”]*(?:£|\d|pounds?|quid)[^”]*”/iu.test(question)).map(text => ({ text, room: 1, kept: false }))];
  const unanswered = owed.filter(({ line, i }) => {
    const at = evidence.find(e => e.room > 0 && !(line === null && e.kept) && (!item.works || names(e.text, item.works[i])));
    if (!at) return true;
    at.room--;
    return false;
  });
  const said = (list: typeof owed) => list.map(({ line, i }) => `${item.works?.[i] ? `${item.works[i]} ` : ""}${line === null ? "to ask" : pounds(first(line)!)}`).join(", ");
  if (unanswered.length > 0 && out.lines.length > 0)
    reasons.push(unpriced.length === 0 ? `total shows complete but ${unanswered.length} said job(s) have no row (${said(unanswered)})`
      : `${unanswered.length} said job(s) have no open row or question of their own (${said(unanswered)}): pricing the open rows still leaves the total short`);
  // A case that needs a clarification needs it whether or not a price was kept.
  if (item.ask && !out.questions.some(question => new RegExp(item.ask!, "iu").test(question)))
    reasons.push(`missing the required question /${item.ask}/`);
  const warned = reasons.length > 0 && out.questions.some(question => /kept as the price for the whole line|confirm|check/iu.test(question));
  if (reasons.length) return result("wrong", reasons, warned);
  if (badOffer.length) return result("offered-wrong", badOffer.map(offer => `offers ${pounds(offer.pence)} for ${offer.room ?? "the whole job"}, which was not said as that total`));
  if (out.lines.length === 0 && item.lines.length > 0) return result("lost", ["no rows at all for said work"]);
  if (owed.every(({ line }) => line === null) && unpriced.length === owed.length && unpriced.every(line => line.unitPricePence === null)) return result("exact", []);
  return result("asks", [`${unpriced.length} row(s) left open to ask`]);
}
