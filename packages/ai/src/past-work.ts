// XM-3 (8 Dec cross-model stress test, SQ-ST-07): work the builder says was already done or already charged ("Boiler
// service was done in January, £110", "Masking tape I already charged, £12", "Fixed the tap last week for £25") is not
// part of this quote. Its price is opened with one question: the row stays so the builder can add it back if it does
// belong. A price is only ever opened here, never set or changed. The words looked at are the price's own stretch of
// its sentence: from the sentence start (or the money said before it) to the price, plus what follows the price up to
// the next money or the sentence end ("…two hundred quid, already invoiced").
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const PAST_VERB = String.raw`(?:did|done|fitted|built|made|fixed|finished|completed|went\s+in|stripped(?:\s+out)?|ran|run|papered|repointed|patched|unblocked|took|charged|invoiced|billed|laid|hung|replaced|installed|serviced|cleared|tiled|painted|plastered|skimmed|settled|paid|(?:i|we)(?:['’]ve|\s+have|\s+had)?\s+put)`;
const WEEKDAY = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)`;
const MONTH = String.raw`(?:january|february|march|april|may|june|july|august|september|october|november|december)`;
const WHEN = String.raw`(?:last\s+(?:week|month|year|time|spring|summer|autumn|winter|night|weekend|visit|job|${WEEKDAY})|yesterday|earlier(?:\s+(?:today|on|this\s+week))?|the\s+other\s+day|this\s+morning|in\s+(?:the\s+)?(?:${MONTH}|spring|summer|autumn|winter)|on\s+${WEEKDAY}|${WEEKDAY})`;
const W = (body: string) => new RegExp(String.raw`(?<![\p{L}'’])(?:${body})(?![\p{L}])`, "iu");
/** Already, next to a past verb ("already done", "done already", "I've already run", "already charged"). */
const ALREADY = W(String.raw`already\s+(?:\p{L}+\s+){0,2}${PAST_VERB}|${PAST_VERB}(?:\s+\S+){0,6}\s+already|already\s+(?:invoiced|charged|settled|paid|sorted|done)|(?:['’]s|is|was|were|been)\s+(?:all\s+|half\s+)?done(?!\s+(?:by|for|in|properly|right|before|once|when|first))`);
/** "Tap's done" ("'s" right after the word, which W's look-behind can't see). */
const OWN_DONE = /\p{L}['’]s\s+(?:all\s+|half\s+|been\s+)?done(?![\p{L}])(?!\s+(?:by|for|in|properly|right|before|once|when|first))/iu;
/** Money already settled ("already invoiced", "they've settled up", "cash in hand", "not part of this"). */
const TERMS = String.raw`(?!\s+(?:on\s+(?:completion|finish|the\s+day\s+we\s+finish)|at\s+the\s+end|when|once|monthly|weekly|after|every|per|upon|in\s+stages|then|with|by))`;
const SETTLED = W(String.raw`(?:i|we)(?:['’]ve)?\s+(?:charged|invoiced|billed|taken|been\s+paid)|(?:invoiced|billed)${TERMS}|settled(?:\s+up)?${TERMS}|(?:been|they've|they\s+have|it's|that's)\s+paid|paid\s+(?:up|for\s+already)|that's\s+sorted|not\s+part\s+of\s+this(?:\s+(?:quote|job))?`);
const WHEN_RE = W(WHEN);
/** Review P2-8: a past verb said as a describing word ("a fixed shower screen", "the painted wall") is not work done. */
const VERB_RE = W(String.raw`(?<!(?:a|an|the|new|this|that|these|those|some|my|your|our|their|his|her)\s)(?:${PAST_VERB})(?!\s+(?:price|rate|fee|cost|quote|sum|amount|charge))|was|were`);
const FUTURE = W(String.raw`will|['’]ll|going\s+to|gonna|tomorrow|next\s+(?:week|month|time|${WEEKDAY})|to\s+do|still\s+to|plan(?:ning)?\s+to|should\s+be|by\s+(?:${WEEKDAY}|the\s+end|next|then)|in\s+a\s+day`);
/** What may open the words after the price: the cue itself, never a new subject ("£600, the screed was done…"). */
const TAIL_START = new RegExp(String.raw`^[\s,:–—-]*(?:(?:pounds?|quid)\b[\s,]*)?(?:(?:a|an|per|each)\s+\p{L}+[\s,]*)?(?:(?:plus|inc|incl|including|ex|excluding)\s+vat[\s,]*)?(?:but\s+)?(?:already|(?:it|that|this)['’]s\s+(?:already\s+(?:done|finished|completed|fitted|invoiced|charged|billed|paid)|(?:all\s+)?(?:done|finished|completed))|done|last|yesterday|earlier|this\s+morning|the\s+other\s+day|in\s+${MONTH}|on\s+${WEEKDAY}|that\s+was|which\s+was|(?:it|that|this)(?:\s+(?:was|were|has\s+been|had\s+been)|['’]s\s+been)\s+(?:already\s+)?(?:all\s+)?(?:done|${PAST_VERB})|(?:was|were|been)\s+(?:all\s+)?(?:done|${PAST_VERB})|did|which\s+(?:i|we)\s+did|took|finished|fitted|invoiced|charged|paid|settled|(?:i|we)(?:['’]ve|\s+have)?\s+(?:already\s+)?(?:did|billed|been\s+paid|${PAST_VERB})|(?:it|that|this)['’]s\s+(?:already\s+)?(?:invoiced|charged|billed|paid)|they['’]ve\s+(?:already\s+)?paid)(?![\p{L}])`, "iu");
const LEAD_PAST = new RegExp(String.raw`^[\s,:–—-]*(?:(?:i|we)\s+(?:already\s+)?)?${PAST_VERB}(?![\p{L}])`, "iu");
const REDO = /^(?:repaint|retile|re-tile|redo|rehang|refit|reseal|rebed|renew|rewire)$/iu;
const THING_HISTORY = /^[\s,:–—-]*(?:it|they|this|these|that)\s+(?:was|were|had\s+been)\s+(?!(?:all\s+)?(?:done|finished|fitted|completed)(?![\p{L}]))/iu;
const OWN_ACTION = /(?<![\p{L}])(?:which|that)\s+(?:i|we)(?:['’]ve|\s+have|\s+had)?\s+(?:already\s+)?(?:did|done|finished|completed|invoiced|charged|billed)(?![\p{L}])/iu;
/** Round 2 P1-4: money already billed, whatever the work's schedule ("Fit the tap tomorrow for £90, already invoiced"). */
const BILLED = W(String.raw`already\s+(?:invoiced|charged|billed|paid)|(?:i|we)(?:['’]ve|\s+have)?\s+(?:already\s+)?(?:invoiced|charged|billed|been\s+paid)|(?:it|that|this)(?:['’]s|\s+(?:was|is|has\s+been))\s+(?:already\s+)?(?:invoiced|charged|billed|paid)${TERMS}`);
const RELATIVE_PAST = /(?<![\p{L}])(?:that|which|who)\s+(?:was|were|had\s+been|we|i|they)(?![\p{L}])[^,]*[,\s]*$/iu;
/** A job verb in its plain form opening the price's clause ("Tile the floor £600", "and fit new toilet £150"): new work. */
const IMPERATIVE = /^(?:replace|fit|fix|supply|install|paint|repaint|hang|rehang|tile|retile|re-tile|lay|strip|skim|plaster|clean|unblock|repair|rebuild|seal|reseal|refit|rebed|bleed|change|remove|swap|renew|redo|sort|patch|service|rewire|decorate|take\s+out|put\s+in)$/iu;
const STOP = /[.!?;\n]/u, WINDOW = 240,
  // Round 3 P1-4: a decimal point ("12.5 square metres") does not end the sentence.
  stopAt = (text: string, i: number) => STOP.test(text[i]!) && !(text[i] === "." && /\d/u.test(text[i - 1] ?? "") && /\d/u.test(text[i + 1] ?? "")), WHEN_WORD = /^(?:today|this\s+time)$/iu;

const MONEY = /£\s?\d|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}])/giu;
/** Words that start the next piece of work: a cue after one of these is about that work, not this price. */
const NEXT = /(?<![\p{L}'’])(?<!(?:first|second|the|a|this|my|your)\s)(?:so|then|now|next|new|plus(?!\s+vat)|also|and|actually|but(?!\s+(?:i|we)(?:['’]ve|\s+have)?\s+(?:already\s+)?(?:invoiced|charged|billed|done|did|been\s+paid)|\s+(?:it|that|this)['’]s\s+(?:already\s+)?(?:invoiced|charged|billed|paid|done))|replacing|fitting|fixing|painting|hanging|tiling|laying|stripping|cleaning|repairing|sealing|changing|removing|installing|supplying|replace|fit|fix|supply|install|paint|repaint|hang|rehang|tile|retile|re-tile|lay|strip|skim|plaster|clean|unblock|repair|rebuild|seal|reseal|refit|rebed|bleed|change|remove|swap|renew|redo|sort|patch|service|rewire|decorate|wire|plumb|board|fill|build|move|mount|box\s+in|hook\s+up|sand|render|grout|screed|level|prime|glaze|sweep|lag|insulate|varnish|stain|oil|wax|caulk|mastic|bleed|flush|drain|dig|lift|pave|point|repoint|felt|clad|knock|demolish|clear|skip|deliver|want|wants|need|needs|take\s+out|put\s+in|after\s+that|this\s+time|today|on\s+top|still\s+to\s+do|remaining|what['’]s\s+left)(?![\p{L}])/giu;
/** Is the price at `price` said as work already done or already charged? The words looked at run from the sentence
 * start, the last money said or the last "so / then / now / new …" before the price, to the next money, "so / then …"
 * or the sentence end after it. Words after the price count only when no more money follows in the sentence. */
/** Round 4 P1-5: a written ITEM record whose other cells say it is already billed or done ("ITEM: Fit door | £300 | NOTE:
 * already invoiced"). */
const ITEM_LINE = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*ITEM:/u;
function itemCellsSayPast(text: string, price: Span): boolean {
  const start = text.lastIndexOf("\n", price.start - 1) + 1, stop = text.indexOf("\n", price.end);
  const line = text.slice(start, stop < 0 ? text.length : stop);
  if (!ITEM_LINE.test(line)) return false;
  const cells = `${text.slice(start, price.start)} | ${text.slice(price.end, stop < 0 ? text.length : stop)}`.replace(/(?<![\p{L}])NOTE:/gu, " ");
  return BILLED.test(cells) || ALREADY.test(cells) || SETTLED.test(cells);
}
export function saidAsPastWork(text: string, price: Span): boolean {
  if (itemCellsSayPast(text, price)) return true;
  // At most WINDOW characters each side, so a long run-on note is read in linear time (rows x window).
  let start = price.start;
  while (start > 0 && price.start - start < WINDOW && !stopAt(text, start - 1)) start--;
  let end = price.end;
  while (end < text.length && end - price.end < WINDOW && !stopAt(text, end)) end++;
  const sentence = text.slice(start, end), at = price.start - start, after = price.end - start;
  let from = 0, to = sentence.length, moneyAt = sentence.length, cutBy = "";
  for (const found of sentence.matchAll(MONEY)) {
    const i = found.index!;
    if (i + found[0].length <= at) { if (i + found[0].length > from) { from = i + found[0].length; cutBy = ""; } }
    else if (i >= after) moneyAt = to = Math.min(to, i);
  }
  for (const found of sentence.matchAll(NEXT)) {
    const i = found.index!;
    // Review P1-4: "today" / "this time" start new work only when work words follow them before the price ("Fixed
    // the tap yesterday, today fit the sink £150"); "already done today, £90" stays one stretch.
    if (i + found[0].length <= at && WHEN_WORD.test(found[0]) && !/\p{L}/u.test(sentence.slice(i + found[0].length, at))) continue;
    if (i + found[0].length <= at) { if (i + found[0].length > from) { from = i + found[0].length; cutBy = /^[\s,:–—-]*$/u.test(sentence.slice(Math.max(0, i - 40), i).split(/[,:]|\b(?:and|then|so|now|also|plus|but)\b/iu).pop()!) ? found[0] : ""; } }
    else if (i >= after) to = Math.min(to, i);
  }
  // Review P1-2: the words after the price up to the next piece of work ("£90, already invoiced, and fit the sink £150")
  // are this price's own, even when more money follows later in the sentence. Words running straight into the next
  // money are about that money ("£320, they've paid a deposit of £500 already"), so they don't count.
  const rest = to === moneyAt && moneyAt < sentence.length ? "" : sentence.slice(after, to);
  // A row that opens on a plain job verb is new work: a clause about what the thing it names went through before is
  // background ("Redo the plastering that was skimmed last month, £600"), so that clause is left out of its lead.
  let lead = sentence.slice(from, at);
  // Round 3 P1-3: money already billed counts even inside a relative clause ("Fit the tap, which was already invoiced, £90").
  const billedLead = BILLED.test(lead);
  // Round 2 P1-3: "Fit the tap, which I did yesterday, £90" is about the quoted job itself, so it stays.
  // Round 4 P1-4: "which was already done" says the quoted work itself is done, so it stays.
  if (IMPERATIVE.test(cutBy.trim()) && !OWN_ACTION.test(lead) && !/(?<![\p{L}])already(?![\p{L}])/iu.test(lead)) lead = lead.replace(RELATIVE_PAST, " ");
  // Words after the price count only when they open on the cue itself, never on a new subject ("£600, the screed was
  // done yesterday"), and not when their first clause speaks of time to come ("I'll have it done by Tuesday"). A row
  // said in the past tense from its first word ("Took £40 cash for the call out already") keeps all of them.
  const firstClause = rest.replace(/^[\s,:–—-]+/u, "").split(/[,:–—]/u)[0] ?? "";
  // Work being done again ("Repaint the hall £300, it was painted badly last year") is new work: what happened to the
  // thing before is background. Its own words still count ("Redo the patio £400, did it last week").
  const history = REDO.test(cutBy.trim()) && THING_HISTORY.test(rest);
  const tail = !history && (TAIL_START.test(rest) || LEAD_PAST.test(lead)) && !FUTURE.test(firstClause) ? rest : "", both = `${lead} £ ${tail}`;
  if (billedLead || TAIL_START.test(rest) && BILLED.test(firstClause)) return true;
  if (FUTURE.test(lead)) return false;
  // Said before the price, or around it ("Took £40 cash for the call out already", "that was £300 last week").
  return ALREADY.test(both) || OWN_DONE.test(both) || SETTLED.test(both) || (WHEN_RE.test(both) && VERB_RE.test(both));
}
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
/** Round 2 P3-7: never ends on half a surrogate pair (jsonb refuses one), as capture-fixture-parser's excerpts. */
const clip = (value: string, max: number) => { const cut = value.trim().slice(0, max); return /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut; };
/** Review P2-7: the question quotes the amount it holds open and where it was said, so every opened figure is still
 * accounted for. */
export const pastWorkQuestion = (description: string, text: string, price: Span) =>
  `Was “${clip(description, 120)}” already done or charged? Its price “${clip(text.slice(price.start, price.end), 40)}” (source characters ${price.start + 1}-${price.end}) is not kept in this quote; add it back if it belongs.`;
const totalQuestion = (text: string, total: Span) =>
  `The whole-job price “${clip(text.slice(total.start, total.end), 40)}” (source characters ${total.start + 1}-${total.end}) no longer matches the rows once a price is left open. What is the right total?`;
const opened = () => ({ value: null, provenance: { kind: "defaulted" as const, note: "Said as work already done or charged" } });
/** Every word the check can open on (review P1-1: "I've charged that" has no "already"). */
const PAST_CUE = /already|done|put|invoiced|charged|billed|taken|settled|paid|cash in hand|sorted|part of this|last|yesterday|earlier|other day|morning|january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|spring|summer|autumn|winter/iu;

/** Capture reader: opens each row whose price was said as past or already-charged work, with one question each. */
export function openPastWorkProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!PAST_CUE.test(text)) return proposal;
  const questions = [...proposal.questions];
  let changed = false;
  const ask = (description: string, price: Span) => { changed = true; questions.push({ question: { value: pastWorkQuestion(description, text, price), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } }); };
  const lines = proposal.lines.map(line => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !saidAsPastWork(text, price)) return line;
    ask(line.description.value, price);
    return { ...line, unitPricePence: opened() } as typeof line;
  });
  // Review P2-5: a whole-job total said as past work is asked like a row, and a stated total no longer reconciles once
  // a row's price is opened. Either way it is dropped (it is metadata only, never a row).
  const { wholeJobPrice, ...rest } = proposal;
  const total = wholeJobPrice ? spanOf(wholeJobPrice) : null;
  if (total && saidAsPastWork(text, total)) ask("the whole job", total);
  // Round 2 P2-5: a total that no longer matches its rows is asked about, citing where it was said.
  else if (total && changed) questions.push({ question: { value: totalQuestion(text, total), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
  if (!changed) return proposal;
  return { ...rest, lines, questions } as JobRecordProposal;
}

/** Reader A: the same for its lines. */
export function openPastWorkUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!PAST_CUE.test(text)) return understanding;
  const questions: T["questions"] = [...understanding.questions];
  let changed = false, opens = false;
  const ask = (item: T["questions"][number]) => { changed = true; if (questions.length < 200) questions.push(item); };
  const lines = understanding.lines.map((line, lineIndex) => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !saidAsPastWork(text, price)) return line;
    opens = true; ask({ text: pastWorkQuestion(line.description.value, text, price), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened() };
  });
  // Review P2-5: a room price or whole-job price said as past work ("Bathroom all in £500, already invoiced") is
  // dropped and asked like a row; a whole-job total no longer reconciles once any row is opened, so it goes too.
  const openedAreas = new Set(understanding.lines.filter((line, index) => lines[index] !== line).map(line => line.areaKey));
  const areaPrices = understanding.areaPrices.filter(price => {
    // Round 3 P2-7: a room price over a row just opened no longer matches its rows, so it is asked, never offered.
    if (!saidAsPastWork(text, price.provenance.span)) {
      if (!openedAreas.has(price.areaKey)) return true;
      ask({ text: totalQuestion(text, price.provenance.span).replace("The whole-job price", "The room price"), areaKey: price.areaKey });
      return false;
    }
    ask({ text: pastWorkQuestion(understanding.areas.find(area => area.key === price.areaKey)?.name.value ?? "this room", text, price.provenance.span), areaKey: price.areaKey });
    // Round 4 P2-7: a whole-job total over a room price just dropped no longer stands either.
    opens = true;
    return false;
  });
  const total = understanding.wholeJobPrice;
  const pastTotal = !!total && saidAsPastWork(text, total.provenance.span);
  if (pastTotal) ask({ text: pastWorkQuestion("the whole job", text, total!.provenance.span) });
  else if (total && opens) ask({ text: totalQuestion(text, total.provenance.span) });
  if (!changed) return understanding;
  return { ...understanding, lines, areaPrices, wholeJobPrice: total && !pastTotal && !opens ? total : null, questions };
}
