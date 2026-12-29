// ONE-ITEM (Ben 23 Dec): "A recording with one item and one clear price can become one priced line for the builder to
// confirm." A recording that is only some words and one £ figure ("Skip hire £280.", "£280 for skip hire.") used to
// come out as one unpriced line asking "Which work is this price for?", because no work verb was said. Here, and only
// here, the figure is pre-filled as that line's price and the line stays blocked until the builder presses the
// existing "Yes, £280 is right" confirm (core bare-amount-answer: no typed reply counts as a yes). Anything that is
// not plainly one item at one firm price keeps asking exactly as before. Ben's 13 Dec stop on open-ended reader
// patching still stands: this is one fixed rule, scored on the locked benchmark.
import type { JobRecordProposal } from "@jobguard/core";
import { spokenVerb, workClause } from "./capture-fixture-parser.js";

/** The confirm question. core's bareAmountAsk reads it, so the review screen and the server block the row the same way. */
export const oneItemQuestion = (said: string, pence: number, description: string) =>
  `You said “${said.trim().slice(0, 80)}” for one item. Is that £${String(pence / 100).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")} for “${description.trim().slice(0, 300)}”?`;

// Whole pounds only, said with £ before or "pounds"/"quid" after: "£280", "£1,200", "280 pounds", "1200 quid".
const FIGURE = String.raw`(?:£\s?(?:\d{1,3}(?:,\d{3})+|\d{1,6})|(?:\d{1,3}(?:,\d{3})+|\d{1,6})\s?(?:pounds|quid))`;
const END = String.raw`\s*[.!]?\s*$`;
// "Skip hire £280." / "Skip hire, £280" / "Skip hire: £280" / "Skip hire for £280" / "Skip hire 280 pounds"
const after = new RegExp(String.raw`^(?<words>[^\d£]+?)(?:\s*[,:–—-]\s*|\s+for\s+|\s+)(?<price>${FIGURE})${END}`, "iud");
// "£280 for skip hire." / "280 quid for the skip hire"
const before = new RegExp(String.raw`^(?<price>${FIGURE})\s+for\s+(?<words>[^\d£]+?)${END}`, "iud");

// Words that make the figure something other than one firm line price, or the recording more than one item.
const notOnePrice = new RegExp([
  // payments, discounts, totals
  String.raw`or|either|vs|versus|option|options|alternative|no|without|except|omit|omitted|exclude|excluded|due|advance|remaining|rest|left|rebate|voucher|goodwill|subtotal|sub-total|contingency|contingencies|retention|retain|retained|minus|saving|savings|back|tax|taxes|invoice|invoiced|bill|billed|stage|interim|final|instalment|installment|day|days|week|weeks|hour|hours|month|months|deposit|paid|pay|paying|payment|upfront|up front|balance|owed|owing|outstanding|refund|credit|cash|discount|off|less|reduced?|knock|deducted?|total|totals|altogether|overall|all in|all-in|in total|whole job|whole lot|the lot|everything|quote|quoted|price|priced|cost|costs|costing|comes to|come to|works out|budget|deal|free`,
  // repair round 2: negative amounts, money back and reductions (never a positive line price)
  String.raw`negative|neg|minus|less|off|deduct|deducts|deducted|deducting|deduction|deductions|subtract|subtracts|subtracted|subtracting|refund|refunds|refunded|refunding|reimburse|reimburses|reimbursed|reimbursing|reimbursement|credit|credits|credited|crediting|rebate|rebates|rebated|overpaid|overpay|overpayment|overcharge|overcharged|discount|discounts|discounted|reduction|reductions|reduce|reduces|reducing|subtraction|subtractions|knock|knocked|take away|taken away|takeaway|owe|owed|owing|give back|money back|cashback|cash back`,
  // rates
  String.raw`per|each|every|apiece|daily|weekly|monthly|hourly|rate|a (?:day|week|month|hour|metre|meter|m|sqm|square|linear|room|visit|door|window|item|unit|roll|sheet|bag|tonne|ton|load|go|time|piece|panel|socket|light|radiator|tile|course|run)`,
  // VAT
  String.raw`vat|inc|incl|including|included|inclusive|plus|ex|excl|excluding|exclusive|net|gross`,
  // not firm
  String.raw`about|around|roughly|rough|approx|approximately|circa|ish|maybe|possibly|perhaps|probably|might|could|up to|upto|max|maximum|min|minimum|at least|from|starting|start at|allowance|allow|estimate|estimated|estimating|provisional|prov|pc sum|prime cost|ballpark|guess|guessing|range|between|or so|say|call it|tbc|to be confirmed|depending|depends|if`,
  // corrections
  String.raw`sorry|make that|actually|no wait|wait|instead|correction|scratch that|rather|i mean|change that|not`,
  // more than one item
  String.raw`and|also|then|with|both|plus|as well|another|other|extra|extras|second|again`,
  // counts and sizes said in words
  String.raw`zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|k|dozen|half|quarter|couple|pair|few|several|first|third|fourth|fifth|single|double|twin|triple|once|twice`,
].map(group => String.raw`\b(?:${group})\b`).join("|"), "iu");
// A sentence, not a named item: anyone doing or saying something. Items with a work verb already price today, and
// the ones they leave open ("I can fit the basin the plumber supplied for £230") are held on purpose, so the rule
// never reaches them.
const sentenceWord = /^(?:i|i'll|i’ll|i'm|i’m|i'd|i’d|we|we'll|we’ll|we're|we’re|you|you'll|you’ll|he|she|it|it's|it’s|they|they'll|they’ll|can|can't|can’t|cannot|will|won't|won’t|would|should|could|shall|is|isn't|isn’t|are|aren't|aren’t|was|wasn't|wasn’t|were|be|been|being|do|does|doesn't|doesn’t|don't|don’t|did|didn't|didn’t|need|needs|needed|to|going|gonna|want|wants|let's|let’s|just|confirm|confirmed|supplied|supplies|purchased|bought|sourced|sources|sells|sold|retails|advertised|listed|stocks|individually|separately|amount|figure|sum)$/u;
// Words that name no work on their own.
const filler = new Set(["the", "a", "an", "for", "is", "it", "its", "it's", "that", "this", "so", "ok", "okay", "right", "um", "er", "uh", "erm", "job", "work", "works", "labour"]);

/** The one item and its price, when the whole recording is exactly that and nothing else. */
export function oneItemPrice(text: string): { words: { start: number; end: number }; price: { start: number; end: number }; pence: number } | null {
  if (/[\r\n;?]/u.test(text) || text.length > 200) return null;
  const lead = text.length - text.trimStart().length, body = text.trim();
  const match = after.exec(body) ?? before.exec(body);
  if (!match?.groups) return null;
  const words = match.groups.words!, price = match.groups.price!;
  // Outside review (P1, then Y8b): a sign before the figure, touching it ("Skip hire -£280") or spaced ("Skip hire - £280"),
  // may be a negative amount, so it is never read as a price; the recording keeps asking as before.
  if (/[-‐‑‒–—―−﹣－]\s*$/u.test(body.slice(0, match.indices!.groups!.price![0]))) return null;
  // The words: one plain item. No other number of any kind, no sentence break, no other sign, nothing that makes
  // the figure a rate, a payment, a total, a VAT-inclusive or rough figure, or a correction.
  // Codex BD1: the word lists are checked on the words as said and again with hyphens and runs of spaces made one space,
  // and with them taken out, so "take-away", "take  away" and "give-back" are refused as "take away" and "give back" are.
  const spaced = words.replace(/[\s\-‐‑‒–—―]+/gu, " "), joined = words.replace(/[\s\-‐‑‒–—―]+/gu, "");
  if (/[\d.!£$€%#@&+*/=()[\]{}"“”]/u.test(words) || /,/u.test(words) || [words, spaced, joined].some(form => notOnePrice.test(form))) return null;
  if (!/^[\p{L}\s'’-]+$/u.test(words)) return null;
  // A short name for one thing: at most four words, each starting with a letter, none a work verb or a sentence word.
  const each = words.trim().split(/\s+/u);
  if (each.length > 4 || each.some(word => !/^\p{L}[\p{L}'’-]*$/u.test(word))) return null;
  // A plural item ("Radiators £90") could be a price each or for all of them: it keeps asking.
  // Codex BD1 P2: any final "s" except -ss, -us, -is and "gas" ("Sofas £500", "Fascias £280" ask too).
  const last = each[each.length - 1]!.toLowerCase();
  if (/s$/u.test(last) && !/(?:ss|us|is)$/u.test(last) && last !== "gas") return null;
  if (workClause(words.trim()) || each.some(word => workClause(word) || spokenVerb.test(word) || sentenceWord.test(word.toLowerCase()))) return null;
  const content = words.toLowerCase().split(/[\s-]+/u).filter(word => word && !filler.has(word));
  // "Labour £500." is a line; "The job £500." is not.
  if (!content.length && !/\blabour\b/iu.test(words)) return null;
  const pounds = Number(price.replace(/[£,\s]|pounds|quid/giu, ""));
  if (!Number.isSafeInteger(pounds) || pounds < 1 || pounds > 100_000) return null;
  const [wordsFrom] = match.indices!.groups!.words!, [priceFrom, priceTo] = match.indices!.groups!.price!;
  const trimmedStart = lead + wordsFrom + (words.length - words.trimStart().length), trimmedEnd = lead + wordsFrom + words.trimEnd().length;
  const priceAt = lead + priceFrom;
  return { words: { start: trimmedStart, end: trimmedEnd }, price: { start: priceAt, end: lead + priceTo }, pence: pounds * 100 };
}

type Proposal = JobRecordProposal;
const span = (cell: { provenance: { kind: string; span?: unknown } }) =>
  cell.provenance.kind === "extracted" ? cell.provenance.span as { sourceId: string; sourceVersion: number; start: number; end: number } : null;

/**
 * Runs last, on the reader's finished proposal. Only a proposal that is one unpriced line for the whole recording
 * changes: that line becomes the item's words at the said figure, pre-filled and blocked by the confirm question.
 * The "Which work is this price for?" and "Check this line" questions it answers are dropped; any other question stays.
 */
export function withOneItemPrice(text: string, proposal: Proposal, options?: { unsure?: readonly unknown[] }): Proposal {
  // A recording with any word the transcriber was unsure of is left as the reader made it: an unsure figure is never pre-filled.
  if (options?.unsure?.length || proposal.lines.length !== 1) return proposal;
  const line = proposal.lines[0]!;
  if (line.unitPricePence.value !== null) return proposal;
  const found = oneItemPrice(text);
  if (!found) return proposal;
  const base = span(line.description);
  if (!base) return proposal;
  const said = text.slice(found.price.start, found.price.end), description = text.slice(found.words.start, found.words.end);
  const at = (where: { start: number; end: number }) => ({ kind: "extracted" as const, span: { ...base, start: where.start, end: where.end } });
  // Only the questions this line's figure raised: the unplaced-price question naming this figure and the whole-note
  // "Check this line" prompt. Anything else the reader asked is kept, and then the rule does not apply at all.
  const answered = (value: string) => /^Check this line\. Use Split to make separate work items/u.test(value)
    || (value.startsWith(`You said “${said}”`) && /Which work is this price for\?/u.test(value));
  // Codex BD1 P2: and the reader must have asked where this figure goes. No questions, or only "Check this line", means it
  // never read the figure as an unplaced price, so the rule does not apply.
  if (proposal.questions.some(item => !answered(item.question.value))) return proposal;
  if (!proposal.questions.some(item => item.question.value.startsWith(`You said “${said}”`))) return proposal;
  return {
    ...proposal,
    lines: [{
      ...line,
      description: { value: description, provenance: at(found.words) },
      quantity: { value: "1", provenance: { kind: "defaulted", note: "One item per draft line; confirm before quoting" } },
      unit: { value: "item", provenance: { kind: "defaulted", note: "Draft work item; confirm before quoting" } },
      unitPricePence: { value: found.pence, provenance: at(found.price) },
    }] as Proposal["lines"],
    questions: [{ question: { value: oneItemQuestion(said, found.pence, description), provenance: { kind: "inferred", note: "A human must confirm the price said for this one item" } } }] as Proposal["questions"],
  };
}
