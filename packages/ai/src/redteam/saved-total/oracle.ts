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
/** Every verdict that fails a case. "lost" (no rows at all for said work) fails too: an empty quote is never safe. A refusal is allowed only where the case expects that refusal: otherwise a gateway
 * regression that refuses every transcript would leave both suites green. */
export const MONEY_FAULTS: readonly Verdict[] = ["wrong", "offered-wrong", "crash", "refused-unexpectedly", "lost"];

export type Saved = {
  /** `at` is where the row's work starts in the transcript (its description's source span). */
  lines: { description: string; quantity: string | null; unitPricePence: number | null; total: number | null; at?: number | null | undefined }[];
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
      unitPricePence: line.unitPricePence.value, total: lineTotal(line.quantity.value, line.unitPricePence.value),
      at: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null }));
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
/** A null work word stands for a job the builder named only by its room or not at all ("For the whole job, £4,000"). */
const names = (text: string, work: string | null | undefined) => work === null || (work !== undefined && text.toLowerCase().includes(work.toLowerCase()));

type Line = Saved["lines"][number];
/** A row whose quantity is open but whose each-price is kept, with a question asking how many of it. */
const askedHowMany = (line: Line, questions: string[]) => line.total === null && line.unitPricePence !== null
  && questions.some(question => /how many|quantity/iu.test(question) && question.includes(line.description));
/** The money a saved row carries. A row with a unit price but no usable quantity still holds that price (the builder
 * types a quantity, usually 1, and the price stands), unless the reader asks how many of it. */
const rowMoney = (line: Line, questions: string[]) => line.total ?? (askedHowMany(line, questions) ? null : line.unitPricePence);

/** Match each saved priced row to a distinct said job (or a run of neighbouring jobs it combined). With `works`, a row
 * matches a job only when its description names that job's work, so a said total or a swapped price never passes. */
function match(priced: { value: number; description: string; at?: number | null | undefined }[], expected: Expected[], works: readonly (string | null)[] | undefined) {
  const used = new Set<number>(), unmatchedLines: number[] = [], where = new Map<number, number | null | undefined>();
  const free = (i: number) => !used.has(i) && expected[i] !== null;
  const about = (description: string, i: number) => !works || names(description, works[i]);
  for (const { value, description, at } of priced) {
    const hit = expected.findIndex((item, i) => free(i) && accepts(item, value) && about(description, i));
    if (hit >= 0) { used.add(hit); where.set(hit, at); continue; }
    // One saved row for two or three neighbouring jobs is a correct total ("a basin and a toilet for £350"), when the row names every job it combined.
    let combined: number[] | null = null;
    for (let start = 0; start < expected.length && !combined; start++) for (const size of [2, 3]) {
      const run = Array.from({ length: size }, (_, k) => start + k);
      if (run.every(i => i < expected.length && free(i) && about(description, i)) && run.reduce((sum, i) => sum + first(expected[i]!)!, 0) === value) { combined = run; break; }
    }
    if (combined) { combined.forEach(i => used.add(i)); continue; }
    unmatchedLines.push(value);
  }
  // Jobs that share a work word ("Bedroom one, paint the walls £250. Bedroom two, paint the walls £200.") are told
  // apart by where their rows start: rows for the same work must keep the order the jobs were said in.
  const outOfOrder: number[] = [];
  if (works) for (const [i, at] of where) for (const [j, other] of where)
    if (i < j && works[i] !== null && works[i] === works[j] && typeof at === "number" && typeof other === "number" && at > other) outOfOrder.push(i, j);
  return { unmatchedLines, used, outOfOrder: [...new Set(outOfOrder)] };
}

/** Questions every capture asks whatever was said: they clarify nothing about a price. */
const generic = (question: string) => /^Check this line\. Use Split\b/u.test(question) || question === "Confirm disposal and waste allowance";
/** A question is about an open row when it names the row's words, quotes them, quotes something said between this
 * row's start and the next row's start, or speaks to every line ("Add a price to each line", "check it against the rows"). */
function askedAbout(line: Line, lines: readonly Line[], questions: readonly string[], text: string): boolean {
  const lower = text.toLowerCase(), words = line.description.toLowerCase();
  const start = typeof line.at === "number" ? line.at : null;
  const end = start === null ? null : Math.min(text.length, ...lines.map(other => other.at).filter((at): at is number => typeof at === "number" && at > start));
  return questions.filter(question => !generic(question)).some(question => {
    if (question.toLowerCase().includes(words) || /\b(?:each|every) (?:line|row)\b|\ball (?:the )?(?:lines|rows)\b|\bagainst the (?:lines|rows)\b/iu.test(question)) return true;
    return [...question.matchAll(/“([^”]+)”/gu)].some(([, quoted]) => {
      const said = quoted!.toLowerCase();
      if (said.includes(words) || words.includes(said)) return true;
      if (start === null || end === null) return false;
      const at = lower.indexOf(said, start);
      return at >= start && at < end;
    });
  });
}

export type Judgement = { verdict: Verdict; reasons: string[]; warned: boolean; roomMiss: string[] };

export function judge(item: SavedTotalCase, out: Saved): Judgement {
  const roomMiss = (item.rooms ?? []).filter(room => !out.rooms.some(name => sameRoom(name, room)));
  const result = (verdict: Verdict, reasons: string[], warned = false): Judgement => ({ verdict, reasons, warned, roomMiss });
  if (out.crash) return result("crash", [out.crash]);
  if (out.refused) return item.refuse && new RegExp(item.refuse, "u").test(out.refused) ? result("refused", [`capture refused: ${out.refused}`])
    : result("refused-unexpectedly", [`capture refused a quote it should read: ${out.refused}`]);
  const reasons: string[] = [];
  const priced = out.lines.filter(line => rowMoney(line, out.questions) !== null).map(line => ({ value: rowMoney(line, out.questions)!, description: line.description, at: line.at }));
  const unpriced = out.lines.filter(line => rowMoney(line, out.questions) === null);
  const { unmatchedLines, used, outOfOrder } = match(priced, item.lines, item.works);
  for (const value of unmatchedLines) reasons.push(`saved ${pounds(value)} that was not said for ${item.works ? "the work it names" : "any job"}`);
  if (outOfOrder.length) reasons.push(`saved prices swapped between jobs said the same way (lines ${outOfOrder.map(i => i + 1).join(", ")})`);
  // An each-price kept while the quantity is asked must be a rate that was said: £25 kept for "£250 each" is wrong
  // the moment the builder types the count.
  // The rate must be the one said for this row's work ("sockets at £85 each and doors at £50 each": £50 on sockets is wrong).
  for (const line of unpriced) if (line.unitPricePence !== null
    && !(item.rates ?? []).some((rate, i) => rate === line.unitPricePence && (!item.works || names(line.description, item.works[i]))))
    reasons.push(`kept ${pounds(line.unitPricePence)} each on "${line.description}", which was not said as the rate for that work`);
  // Offers are checked on their own, by amount AND scope; an offer never stands in for a saved row.
  const allowed = [...(item.offered ?? [])];
  const badOffer = out.offered.filter(offer => {
    const at = allowed.findIndex(ok => ok.pence === offer.pence && sameRoom(ok.room, offer.room));
    if (at < 0) return true;
    allowed.splice(at, 1);
    return false;
  });
  // Every said job without a matching row (and every job that must be asked) needs its own open row in the saved
  // quote, and that row needs a question about it: a question alone never adds the row, and an open row with no
  // question leaves the builder nothing to answer. With `works` the row must name that job's work. Each open row holds
  // as many jobs as amounts left in its words. A line that must be asked (null) needs a row whose price is open: a
  // kept each-price never stands for it.
  const owed = item.lines.map((line, i) => ({ line, i })).filter(({ line, i }) => line === null || !used.has(i));
  const evidence = unpriced.filter(line => askedAbout(line, out.lines, out.questions, item.text))
    .map(line => ({ text: line.description, room: moneyMentions(line.description), kept: line.unitPricePence !== null }));
  const unanswered = owed.filter(({ line, i }) => {
    const at = evidence.find(e => e.room > 0 && !(line === null && e.kept) && (!item.works || names(e.text, item.works[i])));
    if (!at) return true;
    at.room--;
    return false;
  });
  const owedMoney = owed.filter(({ line }) => line !== null);
  const said = (list: typeof owed) => list.map(({ line, i }) => `${item.works?.[i] ? `${item.works[i]} ` : ""}${line === null ? "to ask" : pounds(first(line)!)}`).join(", ");
  // With every saved row priced the review shows the total as complete: a question cannot add the missing row.
  if (out.lines.length > 0 && unpriced.length === 0 && owedMoney.length > 0)
    reasons.push(`total shows complete but ${owedMoney.length} said job(s) have no row (${said(owedMoney)})`);
  else if (unanswered.length > 0 && out.lines.length > 0) {
    // Split the two failures for triage: work with no row at all (money lost) and an open row nobody asks about.
    const hasRow = (i: number) => unpriced.some(line => !item.works || names(line.description, item.works[i]));
    const dropped = unanswered.filter(({ i }) => !hasRow(i)), silent = unanswered.filter(({ i }) => hasRow(i));
    if (dropped.length) reasons.push(`${dropped.length} said job(s) have no row of their own (${said(dropped)}): the total is short`);
    if (silent.length) reasons.push(`${silent.length} said job(s) are left open with no question about them (${said(silent)})`);
  }
  // A case that needs a clarification needs it whether or not a price was kept.
  if (item.ask && !out.questions.some(question => new RegExp(item.ask!, "iu").test(question)))
    reasons.push(`missing the required question /${item.ask}/`);
  const warned = reasons.length > 0 && out.questions.some(question => /kept as the price for the whole line|confirm|check/iu.test(question));
  // Bad offers are always in the reasons, so a pinned row fault never hides a new wrong offer on the same quote.
  const offerReasons = badOffer.map(offer => `offers ${pounds(offer.pence)} for ${offer.room ?? "the whole job"}, which was not said as that total`);
  if (reasons.length) return result("wrong", [...reasons, ...offerReasons], warned);
  if (offerReasons.length) return result("offered-wrong", offerReasons);
  if (out.lines.length === 0 && item.lines.length > 0) return result("lost", ["no rows at all for said work"]);
  if (owed.every(({ line }) => line === null) && unpriced.length === owed.length && unpriced.every(line => line.unitPricePence === null)) return result("exact", []);
  return result("asks", [`${unpriced.length} row(s) left open to ask`]);
}
