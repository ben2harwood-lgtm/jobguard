// XM-2 (8 Dec cross-model stress test, SQ-ST-07): a total said over other work ("Total for the kitchen fit is £690",
// "Both bedrooms together £1,160", "the whole thing's £500", "that's £450 for the two") was saved as its own row,
// double counting the rows it adds up. Such a row's price is opened with one question; a price is never set here.
// The words looked at are the price's own stretch of its sentence (bounded by other money and "so / then / and",
// at most WINDOW characters each side); words after the price count only when no more money follows in the sentence.
import { calculateNetLine, money, parseQuantity, type JobRecordProposal, type JobUnderstanding } from "@jobguard/core";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const STOP = /[.!?;\n]/u, WINDOW = 240, LEAD_WORDS = 8;
const CLOSER = /^[\s,]*(?:(?:pounds?|quid)\s+)?(?:all\s+in|all\s+told|in\s+total|altogether|total)(?![\p{L}])[\s,]*(?:(?:erm|um|uh|er)(?![\p{L}])[\s,]*)?/iu;
const MONEY = /£\s?\d[\d,.]*|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}])/giu;
const NEXT = /(?<![\p{L}'’])(?:so|then|and|but|also|plus|now|next)(?![\p{L}])/giu;
/** Total words before the price: "total" ("Total for the kitchen fit is", "the bathroom total is", "a total of"), "all in",
 * "altogether", "in all", "comes to", "adds up to", "together" as a sum ("Together £440", "both bedrooms together",
 * "the service together is"), or "whole" opening its clause ("Whole bathroom £837", "the whole thing's £500"). */
const LEAD = /(?<![\p{L}])(?:(?:grand\s+)?total|all\s+in|altogether|comes?\s+to|came\s+to|adds?\s+up\s+to|(?:both|all|them|those|the\s+two|everything)\s+(?:\p{L}+\s+){0,2}together(?=[\s,]*(?:(?:is|comes\s+to|makes|that['’]s|it['’]s|would\s+be|will\s+be)[\s,]*)?$))(?![\p{L}])|^[\s,:-]*(?:(?:so|and|then|the|yeah|ok(?:ay)?)[\s,]+)*whole\s+(?:thing|lot|job)(?![\p{L}])/iu;
/** Weaker words that also open a single piece of work ("Rewire, all told, £3,200", "Hall and stairs together £550",
 * "Whole kitchen £8,000"): a total only when its figure is the sum of the rows priced just before it. */
const WEAK_LEAD = /(?<![\p{L}])(?:all\s+told|in\s+all(?=\s*(?:[,:;.!?–—-]|$))|(?<!(?:put|get|got|glue|screw|bolt|join|stick|fix)(?:\s+\S+){0,3}\s)together(?=[\s,:;–—-]+(?:is|comes|makes|that['’]s|it['’]s)|\W*$))(?![\p{L}])|^[\s,:-]*(?:(?:so|and|then|the|yeah|ok(?:ay)?)[\s,]+)*(?:together|whole\s+(?!(?:skim|fit|paint|tile|hang|lay|plaster|strip|seal|fix|replace|put|clean|sand|render|box|board|rewire|repaint)(?![\p{L}]))\p{L}+)(?![\p{L}])/iu;
/** A summary said after the price ("yeah that's £450 for the two", "so that's £1,200 all in"): only after "that's". */
const SUMMARY = /(?<![\p{L}])(?:that['’]s|that\s+is|which\s+is|making|makes)\s*$/iu;
const TAIL = /^[\s,]*(?:(?:pounds?|quid)\s+)?(?:for\s+the\s+(?:two|lot|both|three|whole\s+thing)|all\s+in|all\s+told|in\s+total|altogether|total|for\s+both|for\s+everything)(?![\p{L}])/iu;

/** Is the price at `price` said as a total over other work rather than as one piece of work? 2 = said as a total,
 * 1 = said with weaker words that need the earlier rows to add up to it, 0 = one piece of work. */
export function saidAsTotal(text: string, price: Span): 0 | 1 | 2 {
  let start = price.start;
  while (start > 0 && price.start - start < WINDOW && !STOP.test(text[start - 1]!)) start--;
  let end = price.end;
  while (end < text.length && end - price.end < WINDOW && !STOP.test(text[end]!)) end++;
  const sentence = text.slice(start, end), at = price.start - start, after = price.end - start;
  let from = 0, moneyAfter = false, moneyEnd = -1;
  for (const found of sentence.matchAll(MONEY)) {
    const i = found.index!;
    if (i + found[0].length <= at) moneyEnd = from = Math.max(from, i + found[0].length); else if (i >= after) moneyAfter = true;
  }
  for (const found of sentence.matchAll(NEXT)) { const i = found.index!; if (i + found[0].length <= at) from = Math.max(from, i + found[0].length); }
  // Words that close the price said just before ("£135 total", "£1,950 all in") belong to it, not to this one.
  let lead = sentence.slice(from, at);
  if (from === moneyEnd) lead = lead.replace(CLOSER, "");
  // Only the words just before the price ("Total for the kitchen fit is", "Both bedrooms together"): in a long run-on
  // stretch a cue said several pieces of work earlier is about that work. A cut-down lead no longer starts its clause.
  const words = lead.trim().split(/\s+/u);
  if (words.length > LEAD_WORDS) lead = `… ${words.slice(-LEAD_WORDS).join(" ")} `;
  if (LEAD.test(lead) || !moneyAfter && SUMMARY.test(lead) && TAIL.test(sentence.slice(after))) return 2;
  return WEAK_LEAD.test(lead) ? 1 : 0;
}
/** A total covers other work only when that work is priced in the same note: priced before it ("…£260. landing ceiling £190.
 * yeah that's £450 for the two"), or itemised straight after it ("total is £2,600. That's the units fit, £900, …"). A
 * total said first with nothing priced before it is the job's own price ("the whole lot comes to £4,200", "labour and
 * adhesive together £310") and stays. */
const PARTS_AFTER = /^[^.!?;\n]*[.!?;\n]?\s*(?:that['’]s|that\s+is|which\s+is|made\s+up\s+of)(?![\p{L}])(?:(?!deposit)[^.!?\n]){0,60}?(?:£\s?\d|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}]))/iu;
function coversPricedWork(text: string, price: Span, firstMoney: number, priced: readonly Priced[]): boolean {
  // Review P1-1: a bare spoken price ("Plaster the back bedroom, six hundred and fifty") has no £ or "pounds" for MONEY
  // to find, so the readers' own earlier extracted prices count as priced work too.
  return firstMoney >= 0 && firstMoney < price.start || (priced[0]?.start ?? Infinity) < price.start
    || PARTS_AFTER.test(text.slice(price.end, price.end + 300));
}
/** Round 2 P2-5: a payment or reference figure ("Deposit paid £100") is not priced work. */
const PAYMENT = /(?<![\p{L}])(?:deposit|paid|payment|up\s*front|already|budget|estimate)(?![\p{L}])[^.!?;\n]{0,30}$/iu;
const PAYMENT_AFTER = /^\s*(?:deposit|paid|payment|up\s*front|already|budget|estimate)(?![\p{L}])/iu;
const firstMoneyAt = (text: string) => {
  // Round 3 P2-5: the payment word may come straight after the figure ("£100 deposit").
  for (const found of text.matchAll(MONEY)) if (!structured(text, found.index) && !PAYMENT.test(text.slice(Math.max(0, found.index - 40), found.index))
    && !PAYMENT_AFTER.test(text.slice(found.index + found[0].length, found.index + found[0].length + 40))) return found.index;
  return -1;
};
type Priced = { start: number; pence: number | null; words: string };
/** Review P1-3: the row's total the way the quote works it out (core's half-even line maths, never Math.round); null when
 * it can't be worked out, which never adds up to anything. A "line" price is already the row's total. */
const lineTotal = (unit: number, quantity: string | null | undefined, basis?: string) => {
  // Round 2 P2-6: a unit-priced row with no count read ("Fit handles £10 each") has no total.
  if (!quantity && basis !== "line" && basis !== "none") return null;
  try {
    const count = parseQuantity(basis === "line" || basis === "none" || !quantity ? "1" : quantity);
    return count.scaled <= 0n ? null : calculateNetLine(count, money(unit)).pence;
  } catch { return null; }
};
/** Do the rows priced just before `at` (one or more in a row, nearest first) add up to `pence`? null: a row on the way
 * has no total to add (round 2 P2-6, "Fit handles £10 each"), so it can't be told either way. */
function earlierRowsAddUpTo(priced: Priced[], at: number, pence: number): boolean | null {
  let sum = 0, rows = 0;
  for (let i = priced.length - 1; i >= 0; i--) {
    if (priced[i]!.start >= at) continue;
    const row = priced[i]!.pence;
    if (row === null) return rows || priced.some(other => other !== priced[i] && other.start < at) ? null : false;
    sum += row; rows++; // whole pence, far below 2^53: exact
    if (rows >= 2 && sum === pence) return true;
    if (sum > pence) return false;
  }
  return false;
}
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
export const saidTotalQuestion = (said: string) =>
  `Is “${said.trim().slice(0, 120)}” a total for the work said with it, not one more piece of work? It is not saved as its own row; confirm the prices it covers.`;
// Review P2-6: a fresh object for every opened row, so a caller changing one result never changes another.
const opened = () => ({ value: null, provenance: { kind: "defaulted" as const, note: "Said as a total over other work" } });
type PricedLine = { description: { value: string }; unitPricePence: Cited & { value: number | null }; quantity?: { value: string | null }; priceBasis?: string };
/** Review P2-4: a written "JOB:" / "ITEM:" line is the builder's own structure, checked by its own reconciliation; its
 * prices are never opened here and never count as spoken work. */
// Round 3 P1-4: only the parser's own records (upper-case "JOB:" / "ITEM:" starting the line); "Job: Redecoration" is speech.
const STRUCTURED = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*(?:JOB|ITEM):/u;
const structured = (text: string, at: number) => STRUCTURED.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at + 1));
/** A job verb: a row naming one is work of its own, never only a recap of other rows. */
// Round 4 P1-1: a redo ("Repaint", "re-tile") is work of its own too.
const JOB_VERB = /(?<![\p{L}])(?:re-?)?(?:paint|fit|fitt|tile|til|lay|hang|skim|plaster|strip|supply|install|replace|repair|fix|build|clean|seal|sand|render|board|rewire|decorat|remov|take|put|chang|servic|patch|point|repoint|clear|knock|move|level|screed|grout|box|bleed|flush|cut|make|lin|paper|glos|prim|fill|wir|plumb)\p{L}*/iu;
const NOT_NAMES = /^(?:together|both|total|whole|that|this|with|them|those|rooms?|all|lot|thing|job|comes?|came|adds?|makes?|everything|altogether|into|from|just)$/iu;
const stem = (word: string) => word.toLowerCase().replace(/['’]s$|s$/u, "");
/** Round 2 P1-2: the row names at least two rows already priced ("Hall and stairs together £600" after the hall and the
 * stairs), so it is about them whatever its figure. */
function namesEarlier(words: string, kept: readonly Priced[]): boolean {
  const names = new Set((words.match(/\p{L}{4,}/gu) ?? []).filter(word => !NOT_NAMES.test(word) && !JOB_VERB.test(word)).map(stem));
  if (!names.size) return false;
  return kept.filter(row => (row.words.match(/\p{L}{4,}/gu) ?? []).some(word => names.has(stem(word)))).length >= 2;
}
/** Round 4 P1-2: the total names only kinds of work, matching two or more rows already priced ("Painting and tiling
 * together £550" after "Paint the walls" and "Tile the floor"). */
const workStem = (word: string) => word.toLowerCase().replace(/^re-?/u, "").replace(/(?:ing|ed|es|s|e)$/u, "").slice(0, 4);
function namesEarlierWork(words: string, kept: readonly Priced[]): boolean {
  const verbs = new RegExp(JOB_VERB.source, "giu"), stems = new Set((words.match(verbs) ?? []).map(workStem));
  // Only kinds of work and total words: "Paint the hall and stairs together £550" names new things, so it is new work.
  const others = (words.replace(verbs, " ").match(/\p{L}{3,}/gu) ?? []).filter(word => !NOT_NAMES.test(word) && !/^(?:and|the|for)$/iu.test(word));
  if (!stems.size || others.length) return false;
  return kept.filter(row => (row.words.match(new RegExp(JOB_VERB.source, "giu")) ?? []).some(word => stems.has(workStem(word)))).length >= 2;
}
/** Round 2 P1-4: the rows priced straight after it (two or more in a row) add up to it ("total is £2,600. Fit the units
 * £900. Tile the floor £1,100. Fit the sink £600"). */
function laterRowsAddUpTo(later: readonly { pence: number | null }[], pence: number): boolean {
  let sum = 0, rows = 0;
  for (const row of later) {
    if (row.pence === null) return false;
    sum += row.pence; rows++;
    if (rows >= 2 && sum === pence) return true;
    if (sum > pence) return false;
  }
  return false;
}
/** Round 3 P1-2: a row whose words are only total words ("Together £600") after priced work is a total over it, even
 * when the figures disagree; it is opened and asked, never kept as more work. */
const onlyRecapWords = (words: string) => { const all = words.match(/\p{L}+/gu) ?? []; return all.length > 0 && all.every(word => /^(?:and|the|for|it|is|all|in|of|told|up|so|that['’]?s|comes?|to)$/iu.test(word) || NOT_NAMES.test(word)); };
/** Round 3 P1-3: a strong total said before any other price ("total is £2,600" then the units, floor and sink) that two or
 * more priced rows follow is a total over them, even when the figures disagree: opened and asked. Round 4 P1-3: the rows
 * may be named by a noun alone ("Worktops £1,100"). */
const leadsItemisedRows = (items: readonly { pence: number; words: string }[], at: number) =>
  at === 0 && items.length - 1 >= 2;
type Reading = "keep" | "open" | "recap";
/**
 * Each priced row's reading, decided in the order the prices were said, against the rows kept so far only (round 2
 * P1-3: a recap or opened total never counts towards a later one). "keep" = one piece of work; "open" = said as a total,
 * its price opened with a question; "recap" = only the words of a total (no job of its own) that the rows just before
 * it add up to exactly: not kept as a row (round 1 P2-5), still asked. A row naming its own work is never dropped (round
 * 2 P1-1): with weaker words it is opened only when it names earlier rows.
 */
function readings(text: string, lines: readonly PricedLine[]): Reading[] {
  const firstMoney = firstMoneyAt(text);
  const items = lines.flatMap((line, index) => {
    const span = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    return span && !structured(text, span.start) ? [{ index, span, pence: line.unitPricePence.value!, words: line.description.value,
      total: lineTotal(line.unitPricePence.value!, line.quantity?.value, line.priceBasis) }] : [];
  }).sort((a, b) => a.span.start - b.span.start);
  const out: Reading[] = lines.map(() => "keep"), kept: Priced[] = [];
  items.forEach((item, at) => {
    const said = saidAsTotal(text, item.span);
    let read: Reading = "keep";
    if (said) {
      const sum = earlierRowsAddUpTo(kept, item.span.start, item.pence), pure = !JOB_VERB.test(item.words);
      if (sum === null) read = "open";
      else if (said === 2) read = sum ? pure ? "recap" : "open"
        : coversPricedWork(text, item.span, firstMoney, kept) || laterRowsAddUpTo(items.slice(at + 1).map(row => ({ pence: row.total })), item.pence)
          || leadsItemisedRows(items, at) ? "open" : "keep";
      else read = sum && pure ? "recap" : namesEarlier(item.words, kept) || namesEarlierWork(item.words, kept) || wholeOfPricedThing(text, item.span.start)
        || (onlyRecapWords(item.words) && kept.length > 0) || laterRowsAddUpTo(items.slice(at + 1).map(row => ({ pence: row.total })), item.pence) ? "open" : "keep";
    }
    out[item.index] = read;
    if (read === "keep") kept.push({ start: item.span.start, pence: item.total, words: item.words });
  });
  return out;
}
/** "Bathroom: tiles £504, suite £3,400. Whole bathroom £5,504": the "whole" names something already priced in the note
 * (its name said before other money), so it is the total over that work; "Fix tap £60. Whole kitchen £8,000" stays. */
function wholeOfPricedThing(text: string, at: number): boolean {
  const near = text.slice(Math.max(0, at - 80), at);
  const whole = /(?<![\p{L}])whole\s+(\p{L}{3,})(?![\p{L}])(?:(?!£|\d)[^.!?;\n])*$/iu.exec(near);
  if (!whole) return false;
  const before = text.slice(0, at - near.length + whole.index);
  const named = new RegExp(`(?<![\\p{L}])${whole[1]}(?![\\p{L}])`, "iu").exec(before);
  if (!named) return false;
  MONEY.lastIndex = 0;
  const money = MONEY.test(before.slice(named.index)); MONEY.lastIndex = 0;
  return money;
}
const CUE = /total|all in|all told|together|altogether|in all|come|came|adds? up|whole|for the (?:two|lot|three)|for both|for everything/iu;

/** Capture reader: opens a row whose price was said as a total over other work, when the note has other work. */
export function openSaidTotalProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!CUE.test(text)) return proposal;
  const read = readings(text, proposal.lines);
  let questions: JobRecordProposal["questions"] | null = null;
  const lines: JobRecordProposal["lines"] = [];
  for (const [index, line] of proposal.lines.entries()) {
    const price = spanOf(line.unitPricePence), reading = read[index]!;
    if (reading === "keep") { lines.push(line); continue; }
    (questions ??= [...proposal.questions]).push({ question: { value: saidTotalQuestion(text.slice(price!.start, price!.end)), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
    if (reading === "open") lines.push({ ...line, unitPricePence: opened() });
  }
  return questions ? { ...proposal, lines: lines.length ? lines : proposal.lines, questions } : proposal;
}

/** Reader A: the same for its lines. */
export function openSaidTotalUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!CUE.test(text)) return understanding;
  const reads = readings(text, understanding.lines);
  const asks: T["questions"] = [], lines: T["lines"][number][] = [], moved = new Map<number, number>();
  understanding.lines.forEach((line, lineIndex) => {
    const price = spanOf(line.unitPricePence), read = reads[lineIndex]!;
    const said = price ? saidTotalQuestion(text.slice(price.start, price.end)) : "";
    if (read === "recap") { asks.push({ text: said }); return; }
    moved.set(lineIndex, lines.length);
    if (read === "keep") { lines.push(line); return; }
    asks.push({ text: said, lineIndex: lines.length });
    lines.push({ ...line, priceBasis: "none" as const, unitPricePence: opened() });
  });
  if (!asks.length || !lines.length) return understanding;
  // A recap row is gone: questions about it go (its own question above stands for it); the rest follow their row.
  const questions = understanding.questions.flatMap(question => question.lineIndex === undefined ? [question]
    : moved.has(question.lineIndex) ? [{ ...question, lineIndex: moved.get(question.lineIndex)! }] : []);
  return { ...understanding, lines, questions: [...questions, ...asks].slice(0, 200) };
}
