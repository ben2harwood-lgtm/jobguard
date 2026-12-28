import { openUnsureProposal, type UnsureSpan } from "./unsure-figures.js";
import { fixedLinesMatchTotal, suggestCapturePartyClause, type JobRecordProposal, type NamedPriceBinding } from "@jobguard/core";
import { namedPriceRecap, repeatedSummaryItems, unverifiedNamedPrice } from "./named-price-recap.js";
import { hideRoomNumbers, markRoomMoves, misheardHallQuestion, misheardHalls, roomLead, roomOnly, roomPart } from "./room-words.js";
import { fieldPriceRecap, fieldRecapHolds, isHeldFieldPrice } from "./field-price-recap.js";
import { applyRateBasisHolds, rateBasisHolds } from "./rate-basis-holds.js";
import { applySupplierPriceHolds, supplierPriceHolds } from "./supplier-price-holds.js";
import { applyOptionPriceHolds, optionPriceHolds } from "./option-price-holds.js";
import { applyMinimumChargeHolds, minimumChargeHolds, readingPlaced } from "./minimum-charge-holds.js";
import { applyAsidePriceHolds, asidePriceHolds } from "./aside-price-holds.js";
import { conversationalOpenWork } from "./conversation-open-work.js";

export const CAPTURE_FIXTURE_PARSER_VERSION = "structured-capture-fixture/3" as const;
const MAX_PENCE = 1_000_000_000_000n;
export class CaptureFixtureError extends Error {
  readonly code: "INVALID_FIXTURE_SOURCE" | "FIXTURE_STRUCTURE_REQUIRED";
  constructor(code: "INVALID_FIXTURE_SOURCE" | "FIXTURE_STRUCTURE_REQUIRED") {
    super(code); this.code = code; this.name = "CaptureFixtureError";
  }
}
/** The only words, besides room names, that may come before a header total: names a job, never qualifies or works. */
const headerNameWord = /^(?:fictional|final|check|test|demo|sample|practice|example|job|refit|refurb|refurbishment|renovation|makeover|project|works)$/iu;
// Source-facing trimming keeps format characters, including the whitespace BOM, in the cited text.
// RT-FIX-21 repair 4: a linear trim (an end-anchored whitespace regex re-scans a long run at every start).
const trimmable = (char: string) => char !== "\uFEFF" && /\s/u.test(char);
export const trimSourceText = (value: string) => {
  let start = 0, end = value.length;
  while (start < end && trimmable(value[start]!)) start++;
  while (end > start && trimmable(value[end - 1]!)) end--;
  return value.slice(start, end);
};
/** "paint the walls and" loses its trailing joining "and"; linear, never an end-anchored whitespace regex. */
const dropTrailingAnd = (value: string) => {
  if (!/(?:^|[^\p{L}])and$/iu.test(value.slice(-4))) return value;
  let end = value.length - 3;
  if (end === 0 || !/\s/u.test(value[end - 1]!)) return value;
  while (end > 0 && /\s/u.test(value[end - 1]!)) end--;
  return value.slice(0, end);
};
// Offset calculations use the original prefix length, never indices from a shortened recognition copy.
export const leadingContentOffset = (value: string) => /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*/u.exec(value)![0].length;
export type Cell = { value: string; start: number; inferred?: boolean; originalValue?: string; correction?: string; openPrice?: true; recap?: NamedPriceBinding; pricedScopeEnd?: number; pricedScopeStart?: number; fieldRecap?: true; areaHeading?: { value: string; start: number } };
function cells(raw: string, start: number): Cell[] {
  let offset = 5;
  return raw.slice(5).split("|").map(part => {
    const value = trimSourceText(part);
    const leading = part.indexOf(value);
    const cell = { value, start: start + offset + leading };
    offset += part.length + 1;
    return cell;
  });
}
function exactRate(raw: string): number | null {
  // A bounded literal, not a natural-language instruction or executable input.
  const match = /^£(0|[1-9]\d{0,10})(?:\.(\d{1,2}))?$/u.exec(raw);
  if (!match) return null;
  const value = BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  return value <= MAX_PENCE ? Number(value) : null;
}
function explicit(candidates: Cell[], prefix: string): Cell | null {
  if (candidates.length !== 1) return null;
  const cell = candidates[0]!;
  const content = cell.value.slice(prefix.length);
  const value = trimSourceText(content);
  return { value, start: cell.start + prefix.length + content.indexOf(value) };
}

export const unpunctuatedSpeech = (text: string) => !/[!?;\r\n]|(?<!\d)[.,]|[.,](?!\d)/u.test(text);
const workRoomPrefix = new RegExp(`^(?:in|on)\\s+(?:the\\s+)?${roomPart}\\s+(?=\\p{L})`, "iu");
const workWord = /^(?:rip|remove|strip|take|clear|fit|install|supply|new|replace|tile|paint|plaster|skim|board|lay|hang|build|make|fix|repair|wire|plumb|test|prepare|protect|clean|seal|fill|sand|prime|connect|move|cut)\b/iu;
export const timing = /^(?:(?:should|will) take|takes?(?!\s+(?:down|out|up|off|away)\b)|timing|(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:days?|weeks?))\b/iu;
const overallPrice = /^(?:(?:should|will) be\s+)?(?:about|around|roughly|approximately)\s+(?:£?\d)/iu;
// The splitter's spoken verbs count too, so a leading "decorate the bedroom …" is never mistaken for a title.
// Recognition only: never use this copy for source spans or amount parsing.
export const visibleWorkText = (value: string) => value.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").trimStart();
// RT-FIX-21: hosted speech says the work as "we're taking out …, and fitting …"; after "we're" is stripped the clause starts
// with the -ing form. Only a work gerund followed by its object counts ("painting, £300" alone is not).
const gerundWork = /^(?:taking\s+(?:out|down|up|off)|ripping\s+out|stripping\s+out|removing|fitting|installing|replacing|tiling|painting|plastering|skimming|laying|hanging|building|repairing|rewiring|sanding|priming|decorating)\s+(?:a|an|the|new|old|two|three|four|five|six|seven|eight|nine|ten|\d+|all|some|in|up|out|down)\b/iu;
// “The fixed price to repair the wall is …” explicitly introduces the work that follows.
const fixedPriceLead = /^(?:the|our)\s+fixed\s+price\s+to\s+/iu;
export const workClause = (value: string, alreadyVisible = false) => {
  const visible = alreadyVisible ? value : visibleWorkText(value);
  const lead = fixedPriceLead.exec(visible);
  if (lead) return spokenVerb.test(visible.slice(lead[0].length));
  return workWord.test(visible) || namedRepairWork.test(visible) || changeWork.test(visible) || spokenVerb.test(visible) || /^woodwork\s+in\s+gloss\b/iu.test(visible) || gerundWork.test(visible);
};
// A room before a verb is work; a named job such as "Kitchen refit" is a title.
const roomWorkPrefix = new RegExp(`^${roomLead}${roomPart}\\s+`, "iu");
const roomLabelPrefix = new RegExp(`^${roomLead}${roomPart}\\s*[:,–-]\\s*`, "iu");
const captureWorkClause = (value: string, alreadyVisible = false) => {
  const visible = alreadyVisible ? value : visibleWorkText(value);
  if (workClause(visible, true)) return true;
  // "Kitchen: fit door £100" is work after a room label, so a correction after it can target it (#1140 pre-review).
  const room = roomWorkPrefix.exec(visible) ?? roomLabelPrefix.exec(visible);
  const rest = room ? visible.slice(room[0].length) : "";
  return !!rest && !/^(?:refit|re-fit|refurb(?:ishment)?|job|conversion|renovation|makeover|works?)\b/iu.test(rest) && workClause(rest, true);
};
/** A punctuated work opening before a recognised customer/site clause can name the job. */
export function punctuatedWorkTitle(text: string, title: Cell): boolean {
  if (unpunctuatedSpeech(text) || !workClause(title.value) || mentionedAmounts(title.value).length) return false;
  const end = title.start + title.value.length;
  // A first sentence of its own ("Paint the hall, stairs and landing. Paint the woodwork …") names the job, as on sqpv.
  if (/^\s*[.!?](?:\s|$)/u.test(text.slice(end)) && !mentionedAmounts(text).length && !amounts(text).length
    && !new RegExp(`\\d|\\b(?:${numberWord}|hundred|thousand|grand|quid|pounds?)\\b`, "iu").test(title.value)) return true;
  const party = suggestCapturePartyClause(text);
  return !!party && end <= party.start && !text.slice(end, party.start).trim();
}
/** Lowercase speech has no capital-letter name cue. Only explicit names,
 * addresses and job/room labels may consume its first clause. */
export function namedClause(value: string): boolean {
  const visible = visibleWorkText(value);
  return /^practice\s+[\p{L}’'-]+$/iu.test(visible) || roomOnly.test(visible.split(/\s+(?:at|for)\s+/iu, 1)[0]!.replace(/\s+(?:first|next|then)$/iu, "")) || /^(?:job|quote|project)\s*(?::|name\b|title\b|for\b)/iu.test(visible)
    || /^(?:mr|mrs|ms|miss|dr)\b/iu.test(visible)
    || /\b\d+[a-z]?\s+(?:[\p{L}'’-]+\s+){0,5}(?:road|street|lane|avenue|drive|close|way|place|court)\b/iu.test(visible)
    || /^(?:[\p{L}’'-]+\s+){0,3}(?:refit|refurb|refurbishment|renovation|conversion|makeover|job)(?:\s+for\b.*)?$/iu.test(visible)
    || /^[\p{L}’'-]+\s+(?:house|flat|cottage)$/iu.test(visible);
}
export const total = /\b(?:in total|altogether|all in|for the whole job|for the lot|for everything)\b/iu;
// Keep corrupted literals whole so they produce an open price, never a valid prefix or a second work line.
export const invisibleFormat = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const priceLiteral = /(?<![\p{L}\p{N}£.,])(?:[£€$](?=[\d.,\p{Cf}\p{Default_Ignorable_Code_Point}]*[\p{Cf}\p{Default_Ignorable_Code_Point}])[\d.,\p{Cf}\p{Default_Ignorable_Code_Point}]+|[£€$](?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,10})(?:\.\d{1,2}|\.{2,}\d+)?|(?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,10})(?:\.\d{1,2}|\.{2,}\d+)?\s+(?:pounds|quid|euros?|dollars?|pound(?=[.,;!?]*(?:$|\s+(?:each|per|a|an|for|plus|and|including|inc|all|in|altogether|please|then|now)(?![\p{L}])|[.;!?\n]))))(?:[km½]|ish)?(?=$|[^\p{L}\p{N}.,]|[.,](?:\s|$))/giu;
// At a candidate comma/period boundary the old prefix reader sees end-of-input. Reuse the
// exact literal grammar with that right-context check replaced; grouped digits are tried
// before ungrouped digits so £1,200 ends at the clause comma, never the thousands comma.
// Only existence matters here, including rejected/open amounts. Spoken amounts already accept punctuation as right context.
// No K is needed: the grammar permits unbounded whitespace, digit groups and malformed dots.
const boundaryPriceLiteral = new RegExp(priceLiteral.source.slice(0, priceLiteral.source.lastIndexOf("(?=$|")) + "(?=[.,])", priceLiteral.flags);
/** Decimal punctuation, including malformed repeated dots, belongs to the amount rather than a new clause. */
export function amountPoints(text: string): Set<number> {
  const points = new Set<number>();
  for (const match of text.matchAll(/\d(\.+)(?=\d)/gu)) {
    for (let offset = 1; offset <= match[1]!.length; offset++) points.add(match.index + offset);
  }
  return points;
}

// Spoken amounts ("two hundred pounds", "a thousand and fifty quid"): the words are the cited price.
export const numberWords: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const numberWord = `(?:${Object.keys(numberWords).sort((a, b) => b.length - a.length).join("|")})`;
// “Doing the fence repair for £320” and “this roof repair is four hundred pounds” explicitly name
// the work. Leave a bare description or a recollection with no current-price construction open.
const statedRepairSubject = String.raw`(?:(?:doing|our\s+(?:charge|price)\s+for)\s+(?:the|this|a|an)|this)\s+(?:[\p{L}-]+\s+){1,4}`;
// Bare “the … repair” requires a physical object. Other descriptions can introduce estimates or old work.
const repairObject = "gutter(?:ing)?|roof|fence|boiler|window|door|tap|sink|drain|gate|latch|lock|floor|wall|ceiling|plaster|tile|brickwork|pipe(?:work)?";
const namedRepairWork = new RegExp(String.raw`^(?:${statedRepairSubject}|the\s+(?:${repairObject})\s+)repairs?\s+(?:is|are|at|for|comes?\s+to)\s+(?=£|\d|(?:a\s+hundred|a\s+thousand|${numberWord})\b)`, "iu");
// A number word, digit, fraction or multiplier next to an amount, with only "and", "a", "an", "of", hyphens or spaces between.
const unreadNumber = `(?:\\d[\\d,.]*k?|\\b(?:${numberWord}|hundred|hunner|thousand|won(?!['’]t)|million|billion|trillion|grand|k|point|half|halves|quarters?|thirds?|couple|few|dozen|score)(?![\\p{L}]))`;
/** RT-FIX-21 repair 3: a clause that says the work is not being done (or is the customer's own job). */
export const negatedWork = /^(?:(?:right|ok(?:ay)?|so|well|and|then|but|oh)\b[,\s]+)*(?:(?:we|they|i|you)(?:['’]re|['’]ll|['’]m)?\s+(?:are\s+|am\s+)?(?:not|don['’]?t|do\s+not|can['’]?t|cannot|won['’]?t|wont|will\s+not|aren['’]?t|needn['’]?t|shan['’]?t)\b|(?:don['’]?t|do\s+not|never\s+mind|not|no\s+need\s+to)\b|they\s+don['’]?t\s+want\s+us\s+to\b|leave\s+(?:the|that|those|it|them)\b|(?:the\s+)?(?:customer|client|homeowner|owner|they|she|he)\b[^.!?;]{0,80}\b(?:themselves|himself|herself)\b)/iu;
/** RT-FIX-21 repair 4 (SQK-14): a number or currency said in a row's own words. */
export const saidNumber = new RegExp(`[£€$]|\\d|\\b(?:${numberWord}|hundred|thousand|grand|quid|pounds?|bounds)\\b`, "iu");
// RT-FIX-21 repair 5 (pre-review P2): a count before its noun ("two sockets", "3 doors") is not a price said; only the
// numbers left once counts are set aside can be an unread price ("for 5", "two fifty", "six hundred bounds"). After "for" or
// "at" a number is always a price ("for two ton", "for fifty pond"). Before money slang ("two ton", "fifty pond",
// "two monkey") a number is never a count (#1156 pre-review 7308714234).
const countBeforeNoun = new RegExp(`(?<![\\p{L}\\d])(?<!\\b(?:for|at|costs?|price|is|was|about|around)\\s+)(?:\\d+|${numberWord})(?:[\\s-]+${numberWord})?\\s+(?!(?:${numberWord}|pounds?|quid|pence|p|hundred|thousand|grand|bounds|k|each|for|at|tons?|ponds?|ponies|pony|monkeys?|scores?|nicker|bags|squid|notes|fivers?|tenners?|bob|large|g|cash|labou?r|including|inc|incl|plus|parts|materials?|all|total|ex|excl|excluding|vat|net|gross|odd|ish|only|flat|fixed|supplied|fitted|altogether|the|in|on|to|and|or|with|without|then|so)\\b)(?=\\p{L})`, "giu");
export const saysPriceNumber = (value: string) => saidNumber.test(value.replace(countBeforeNoun, " "));
/** RT-FIX-21 repair 4 (SQK-13): "… so no £180 for that" withdraws its own clause, never the work after it. */
export const ownWithdrawal = /\bno\s+(?:£\s?)?\d[\d,.]*(?:\s*(?:pounds|quid))?\s+for\s+(?:that|it|this|those|them)\b/iu;
/** A payment already made, a deposit or up-front money: never a work line. */
// RT-FIX-21 repair 5 (#1132 P1-7): also "put down £100", "£100 down", "gave us / given me / handed over", "towards it".
// #1132 pre-review 7309821189 P1-5, general fail-safe: any money-moving verb (gave, given, handed, transferred, sent us,
// stumped up, put down …) or payment word beside an amount is a payment, never a work line: it is asked about. P1-4: the
// "£X down" branch never restarts inside a number, so a long "1,1,1,…" run is scanned once.
// Pre-review 7310501904 P1-1/P1-2/P2-5: a bare money verb is a payment only beside a person or an amount ("giving us £100",
// "handing me", "gave £100"); "given the access", "wired and tested" and "left handed door" stay work.
// Pre-review 7310926890 P1-4: only us/me/over or a money amount ("giving them two coats", "wiring 4 downlights" stay work);
// 7311344930 P1-2: him/her/them/you/through/across count when an amount follows straight after ("gave you £500").
export const paymentWords = new RegExp(String.raw`\b(?:already\s+paid|paid|pays?\s+(?:us|me|you)|deposit|down\s+payment|up\s*-?\s*front|received|on\s+account|advance|retainer|instal(?:l)?ment|refund(?:ed)?|owe[sd]?|put\s+down\s+(?=£|\d|a\s+deposit|some\s+money|(?:a|${numberWord})\s+(?:hundred|hunner|thousand|grand|quid|pounds?)\b|${numberWord}\s+(?:quid|pounds?)\b)|(?:gave|given|giving|handed|handing|transferr?(?:ed|ing)|wired|wiring|sent|sending)\s+(?:(?:us|me|over)\b|(?:him|her|them|you|through|across)\s+(?=£|\d[\d,.]*\s*(?:pounds|quid)\b|(?:a|${numberWord})\s+(?:hundred|hunner|thousand|grand|quid|pounds?)\b|${numberWord}\s+(?:quid|pounds?)\b)|(?=£|\d[\d,.]*\s*(?:pounds|quid)\b|(?:a|${numberWord})\s+(?:hundred|hunner|thousand|grand|quid|pounds?)\b|${numberWord}\s+(?:quid|pounds?)\b))|hand(?:ed|ing)?\s+over\b|stump(?:ed|ing)?\s+up|chipped\s+in|fork(?:ed|ing)\s+out|cough(?:ed|ing)\s+up|towards\s+(?:it|the\s+(?:job|work|cost|bill|price))\b)|(?<![\d,.£])(?:£\s?\d[\d,.]*|\d[\d,.]*\s*(?:pounds|quid))\s+down\b`, "iu");
/** A said total ("That's £855 for the kitchen", "The whole job comes to £800"): never another line. */
// RT-FIX-21 repair 5 (#1132 P1-4): a room as the subject ("Kitchen comes to £500") is a said total too.
// SQ-ST-01 (7 Dec stress test): "Total for the bathroom £740", "Main bedroom total £535", "The whole lot £1,910",
// "That lounge lot … £983". A clause with exactly one amount that opens like this is a said total, never a row.
const saidTotalLead = new RegExp(String.raw`^(?:(?:so|and|right|ok(?:ay)?|erm?|um)\b[,\s]+)*(?:(?:grand\s+|sub\s*-?)?total\b|(?:the\s+|that\s+|this\s+)?(?!(?:system|note|notes|message|says?|said|is|was)\b)(?:[\p{L}'’]+\s+){1,3}(?:sub\s*-?)?total\b|(?:the\s+|that\s+)?whole\s+(?:lot|job|house|thing|roof(?:\s+job)?)\b|(?:that|this|the)\s+(?:[\p{L}'’]+\s+){0,2}lot\b|(?:it\s+)?all\s*together\b|(?:(?:the\s+)?(?:[\p{L}'’]+\s+){0,2})?(?:comes?|come|adds?)\s+(?:to|up)\b|(?:the\s+)?(?:${roomPart}|upstairs|downstairs|front\s+room|kitchen\s+side|full\s+job)(?:['’]s|\s+is)\s+(?![\p{L}\d]+\s+(?:jobs?|things?|items?|bits?|rooms?)\b)(?=[£\d]|(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b))`, "iu");
// #1309 pre-review P1-1: only filler, room or area words may sit beside the amount ("Total for the bathroom £740",
// "The whole lot £1,910", "Upstairs comes to £X"). "Total rewire £4,500", "Whole house repaint £3,200" and
// "Kitchen is £4,000 for the units" name work, so they stay priced rows.
const totalFiller = new RegExp(String.raw`\b(?:${roomPart}|upstairs|downstairs|front\s+room|kitchen\s+side|so|and|right|ok(?:ay)?|erm?|um|then|the|that|this|that['’]s|it['’]s|is|was|for|of|in|on|all|it|together|altogether|in\s+total|total|grand|sub\s*-?\s*total|subtotal|whole|lot|job|full|house|thing|roof|comes?|adds?|to|up|that\s+lot|including|inc|plus|vat|all\s+in|pounds?|quid|room|rooms|side|area|floor|bit|lounge|lot['’]s)\b`, "giu");
export const saidTotalOnly = (clause: string) => {
  let rest = clause;
  for (const amount of amounts(clause).sort((a, b) => b.index - a.index)) rest = rest.slice(0, amount.index) + " " + rest.slice(amount.index + amount.text.length);
  return !rest.replace(totalFiller, " ").replace(/[^\p{L}\d]+/gu, " ").trim();
};
export const saidTotal = new RegExp(String.raw`^(?:(?:so|and|right|ok(?:ay)?)\b[,\s]+)*(?:(?:the\s+)?\p{L}+\s+total\b(?!\s+(?:of|for)\b)|that['’]?s|that\s+is|it['’]?s|which\s+is|this\s+is|the\s+(?:whole\s+job|whole\s+thing|lot|job|total|[\p{L}]+\s+total)|(?:it|this|that|which|everything|altogether|in\s+total|(?:the\s+)?${roomPart})\b[^.!?;]{0,30}\b(?:comes?|come|adds?|add)\s+(?:to|up))\b`, "iu");
const withdrawal = /\b(?:scratch|scrap|forget|cancel)\b|\bignore\s+(?:that|this|the\s+last(?:\s+one)?)\b|\bdisregard\s+(?:that|this)\b/iu;
// An object followed by a work predicate is an instruction ("make that wall good").
// Articles still permit noun-led replacements ("make that a fire door £200");
// all other correction filler keeps the existing unbounded amount-waiting grammar.
// A price word as the object is always a correction subject ("make that price for the same work £200").
const makeThatWork = `\\s+(?!(?:a|the|after|on|with|without|including|excluding|price|prices|figure|amount|cost|rate|total|charge|quote|sum|${numberWord})\\b)(?:(?!(?:and|then|next|also|pounds?|quid|hundred|thousand|price|prices|figure|amount|cost|costs|rate|total|charge|quote|quotes|sum|estimate|estimates|budget|budgets|valuation|bill|invoice|deposit|slightly|bit|little|tad|lot|much|way|even|far|more|less|somewhat|rather|quite|very|it|one)\\b)[\\p{L}’'-]+\\s+)+(?:good|secure|shut|safe|watertight|level|flush|wider|narrower|higher|lower|straight|square|plumb|sound|weatherproof|waterproof|airtight|tight|neat|tidy|clean|open|close|fit|work)\\b`;
// Coordinator ruling 1 Dec (rt-fix-17 merge): "make that" is always a correction cue; work said after it is kept as an
// open line and asked about (correctionWorkClauses). The pattern below only shapes clause boundaries.
const ordinaryMakeThat = new RegExp(`^make\\s+that(?=${makeThatWork})`, "iu");
// One correction marker guard for splitting, price safety and the builder's question. Never choose between said values.
/** RT-FIX-19 repair: work said as not being done, in a structured ITEM line. */
const itemWithdrawn = /^(?:(?:we|they|i)(?:['’]re|['’]ll|['’]m)?\s+)?(?:(?:are|am|will)\s+)?(?:not|don['’]?t|do\s+not|won['’]?t|no\s+longer|never)\b|\b(?:not\s+doing|no\s+longer\s+doing|leave\s+(?:the|that|it|them)\s+out)\b|\b(?:customer|client|homeowner|owner)\b[^|]{0,80}\b(?:themselves|himself|herself)\b/iu;
export const spokenCorrection = new RegExp(
  `\\b(?:(?:no[\\s,]+)?make\\s+(?:that(?=\\s)|it(?=\\s+(?:£?\\d|${numberWord}(?![\\p{L}])|a[\\s-]+${unreadNumber}|with\\b|without\\b|including\\b|excluding\\b)))` +
  `|oh[\\s,]+it['’]?s|it['’]?s\\s+actually` +
  `|actually|sorry|i\\s+mean(?:t)?|hang\\s+on|wait|nah|nope|no(?!\\s+(?:vat|more|less|charge)\\b)(?!\\s+(?:£\\s?)?\\d[\\d,.]*(?:\\s*(?:pounds|quid))?\\s+for\\s+(?:that|it|this|those|them)\\b)` +
  `|${withdrawal.source}|start\\s+again|correction|not(?=\\s+(?:£?\\d|${numberWord}(?![\\p{L}])))` +
  `|(?:change|revise|replace)\\s+(?:(?:that|the|first)\\s+)*(?:price|figure|amount|first\\s+item|room)\\b|change\\s+the\\s+first\\s+item|change\\s+that\\s+to|revise\\b[^.;!?\\r\\n]{0,60}?\\bprice|the\\b[^.;!?\\r\\n]{0,60}?\\bfigure\\s+was\\s+wrong` +
  `|that\\s+(?:should\\s+be|was\\s+euros|figure\\s+is\\s+a\\s+credit)` +
  `|(?:do\\s+not|don't)\\s+(?:use|bother)|we\\s+are\\s+not\\s+doing|leave\\b[^.;!?\\r\\n]{0,60}?\\bout|cannot\\s+give\\s+a\\s+figure` +
  // RT-FIX-21: ", call it £300" right after work words with no earlier amount in the sentence ("the hallway wants
  // painting, call it £300") is that item's own (hedged) price, not a correction; anywhere else "call it" stays a correction.
  `|or\\s+rather|call\\s+it(?:\\s+[^;!?\\r\\n]{1,100}?\\binstead|(?<=(?:[£€$\\d]|\\b(?:pounds?|quid|grand|hundred|thousand|k)\\b)[^.!?;\\r\\n]{0,300}call\\s+it)(?=\\s)|(?<!\\p{L}\\s*,\\s*call\\s+it)(?=\\s)))\\b`, "iu");
const correctionAtStart = new RegExp(spokenCorrection.source, "iuy");
// #1127 review 7308140484: "make that opening wider" may be ordinary work, not a correction. Its words are kept as an
// open line (no quantity, no price) and asked about, so the work is never lost; no said amount is kept.
// Not a closed list of work adjectives (#1127 review 7308415369): any words after "make that" that do not start with a
// price word, a number or an article may be work ("make that opening bigger"), so they are kept, unpriced, and asked.
const correctionNotObject = "price|prices|figure|amount|cost|costs|rate|total|charge|quote|quotes|sum|estimate|estimates|budget|budgets|valuation|bill|invoice|deposit|it|one|that|this|a|an|the|bit|lot|much|more|less|slightly|little|way|instead|euros?|pounds?|quid|each|plus|vat|extra|ex|inc|including|excluding|without|with|after|before|on|upon|following|having|given|thinking|considering|actually|sorry|um|uh|er|erm|well|so|now|just|really|again|then|in|at|for|to|by|from|if|when|once|since|as|because|once|okay|ok|right|yes|no|maybe|probably|say|call|about|around|roughly|approximately|nearly|almost|over|under|up|down|back|another|other|same";
const changeWork = new RegExp(`^(?:change|changing)\\s+(?:the|a|an)\\s+(?!(?:${correctionNotObject}|room|quantity|count|first|second|wording|description|plan|schedule|date|order|address|name)\\b)\\p{L}`, "iu");
const correctionWork = new RegExp(`\\bmake\\s+that\\s+(?!(?:${correctionNotObject}|${numberWord})\\b)(?![\\p{L}’'-]*(?:${numberWord})\\b)[\\p{L}]{2}[\\p{L}’'-]+(?![\\d£$€])(?:\\s+(?!(?:for|at|and|then|or|but|hundred|thousand|pounds?|quid|${numberWord})\\b)[\\p{L}’'-]+){0,5}`, "iu");
// #1127 review 7309151466: article-led words ("make that a wider opening") are work too when they name something the
// corrected item did not ("opening" after "Fit door"). "make that a fire door" after "Fit door" renames the same item
// (GitHub comment 4732547140), so the correction question alone covers it.
// #1127 review 7309438227: "a little opening" is work ("a little more" is still a price change: "more" rules it out).
const articleNotWork = correctionNotObject.replace("|little|", "|") + "|tad|touch|lots|grand|ton|pony|monkey|score|couple|few|dozen|half|quarters?|thirds?|hundreds?|thousands?|million";
// "a wider opening in the wall": a closing place phrase says where the work is; it never makes the words a price.
const workPlace = /\s+(?:in|on|into|onto|to|by|from|with|above|below|under|over|behind|beside|between|inside|outside|round|around|near)\s+(?:(?:the|a|an|this|that|its|their|our|my|your)\s+)?[\p{L}’'-]+$/iu;
const correctionArticleWork = new RegExp(`\\bmake\\s+that\\s+(?:a|an|the)\\s+(?!(?:${articleNotWork}|${numberWord})\\b)[\\p{L}]{2}[\\p{L}’'-]+(?![\\d£$€])(?:\\s+(?!(?:for|at|and|then|or|but|hundred|thousand|pounds?|quid|${numberWord})\\b)[\\p{L}’'-]+){0,4}`, "iu");
const workWords = (value: string) => (value.toLowerCase().match(/[\p{L}’'-]{3,}/gu) ?? []).map(word => word.replace(/(?:es|s)$/u, ""));
function articleWork(said: string, item = ""): RegExpExecArray | null {
  const found = correctionArticleWork.exec(said);
  if (!found) return null;
  // The corrected item is named before "make that" in the same words, or is the line the correction is attached to
  // ("Fit door £100. Make that a fire door £200."; review 7309438227 P2).
  const named = new Set(workWords(`${item} ${said.slice(0, found.index)}`));
  const phrase = found[0].replace(/^make\s+that\s+(?:a|an|the)\s+/iu, "").replace(workPlace, "");
  const words = workWords(phrase);
  const priceWord = new RegExp(`^(?:${articleNotWork}|${numberWord})$`, "iu");
  // The thing named is the last word ("a wider opening" names an opening; "a fire door" and "a pair of doors" a door).
  // "a couple of hundred": words that run on into a number ("… of") are a price, never work.
  return !words.length || /\s(?:of|and)$/iu.test(found[0]) || (phrase.match(/[\p{L}’'-]+/gu) ?? []).some(word => priceWord.test(word))
    || named.has(words.at(-1)!) ? null : found;
}
/** The ordinary work words said inside spoken corrections, with their source start: kept as open lines, never priced. */
export function correctionWorkClauses(text: string, corrections: readonly Cell[], seen = new Set<number>()): { text: string; start: number }[] {
  return corrections.flatMap(chunk => (chunk.correction ?? "").split("; ").flatMap(said => {
    const found = correctionWork.exec(said) ?? articleWork(said, chunk.value.split(/\bmake\s+that\b/iu)[0]);
    // Reader A moves a chunk's start past its room label ("Kitchen: fit door …"), while the correction keeps the label.
    const after = found ? text.indexOf(said, chunk.start) : -1;
    const at = after >= 0 || !found ? after : text.lastIndexOf(said, chunk.start);
    // "make that fit a fire door" names the replacement work itself: the correction question already covers it.
    if (!found || at < 0 || seen.has(at + found.index) || spokenVerb.test(found[0].replace(/^make\s+that\s+/iu, ""))) return [];
    seen.add(at + found.index);
    return [{ text: found[0], start: at + found.index }];
  }));
}
export const correctionWorkQuestion = (text: string) => `Check “${text.slice(0, 300)}”: is this more work or a correction? It is kept as an open line with no price; confirm before quoting.`;
export function startsWithCorrection(value: string): boolean {
  correctionAtStart.lastIndex = 0;
  return correctionAtStart.test(value);
}
/** The same explicit question follows a correction through both draft readers. */
export const correctionQuestion = (words: string) => `A spoken correction was made: “${words.slice(0, 380)}”. Check the item, room, quantity and price; is the work in or out?`;

// SQ-ST-06: dialect forms of the same words are read as them: "a hunner and twenty" is "a hundred and twenty", and
// "two hundred an' sixty" joins with "and". "n", "&" and run-together words ("fourhundred") still stay open (SQK-10).
const hundredWord = "(?:hundred|hunner)";
const spokenJoin = "(?:and|an['’]?)";
const spokenAmount = new RegExp(`(?<![\\p{L}\\p{N}])(?:a|${numberWord})(?:[\\s-]+(?:${spokenJoin}\\s+)?(?:${numberWord}|${hundredWord}|thousand)){0,12}\\s+(?:pounds|quid)(?:\\s+(?:and\\s+)?${numberWord}(?:[\\s-]+${numberWord})?\\s+(?:pence|p))?(?![\\p{L}\\p{N}])`, "giu");
// Pence left over once every amount is read ("£20 and 50p"), or a number right after an amount ("20 pounds 50").
const loosePence = new RegExp(`(?:^|[^\\p{L}])(?:pence|p)(?![\\p{L}\\p{N}])|\\d+p(?![\\p{L}\\p{N}])`, "iu");
const numberAfter = new RegExp(`^\\s+(?:and\\s+)?(?:\\d|${numberWord}(?![\\p{L}]))`, "iu");
/** Whole pounds from number words, or null when the words are not one well-formed amount. */
export function spokenPounds(words: string): number | null {
  let totalValue = 0, group = 0, last: "unit" | "ten" | "hundred" | "thousand" | null = null;
  const read = words.toLowerCase().replace(/\s+(?:pounds|quid)$/u, "")
    .replace(/(?<![\p{L}])hunner(?![\p{L}])/gu, "hundred").replace(/(?<![\p{L}])an['’]?(?=\s|$)/gu, "and");
  for (const word of read.split(/[\s-]+/u)) {
    if (word === "and") { if (last !== "hundred" && last !== "thousand") return null; continue; }
    if (word === "a") { if (last !== null) return null; group = 1; last = "unit"; continue; }
    // SQ-18: scale words never nest. After "thousand" only 1-999 may follow, so "two thousand and forty five hundred"
    // is not one amount (it stays open and asked), never £6,500.
    if (word === "hundred") { if ((last !== "unit" && last !== "ten") || group === 0 || group > (totalValue ? 9 : 99)) return null; group *= 100; last = "hundred"; continue; }
    if (word === "thousand") { if (last === null || last === "thousand" || totalValue) return null; totalValue = group * 1000; group = 0; last = "thousand"; continue; }
    const value = numberWords[word];
    if (value === undefined) return null;
    if (value >= 20 && value % 10 === 0 && value < 100) { if (group % 100) return null; group += value; last = "ten"; continue; }
    if (last === "unit" || (last === "ten" && value >= 10) || (group % 100 && last !== "ten")) return null;
    group += value; last = "unit";
  }
  return last === null ? null : totalValue + group;
}
export type Amount = { text: string; index: number; pence: number | null };
// Correction splitting needs only token offsets, including open/rejected prices, not validation.
const amountToken = new RegExp(`(?:${priceLiteral.source})|(?:${spokenAmount.source})`, "giu");
const spokenAmountAll = new RegExp(spokenAmount.source, "giu");
const cappedRunBefore = new RegExp(`\\b(?:${numberWord}|hundred|hunner|thousand|a)[\\s-]+$`, "iu");
const partialSpokenBefore = /(?<=(?:\d|\b(?:point|million|billion|trillion|grand))[\s-]*)/iuy;
// Q137 (Ben: "builder won't say pounds"): "Fit new toilet, one hundred and fifty." is £150. A spoken amount said
// bare is pounds only where nothing else fits: after a comma that follows a priced-work phrase, ending its sentence.
// No look-behind: one scanned at every place in a long run of spaces is quadratic (RT-FIX-21 item 6).
const bareClauseAmount = new RegExp(`,\\s+((?:a|${numberWord})(?:[\\s-]+(?:${spokenJoin}\\s+)?(?:${numberWord}|${hundredWord}|thousand)){0,12})(?=\\s*(?:[.;!?\\n]|$))`, "giu");
// A count, another figure or things priced one by one ("Paint the radiators, forty five": each or all?) leave it open.
const bareCountOrFigure = new RegExp(`\\d|£|(?<![\\p{L}])(?:${numberWord}|hundred|thousand|dozen|pair|couple|each|per|every|several|few|some|all|both`
  + `|(?:socket|radiator|rad|tap|sink|basin|door|lock|gate|fan|unit|window|screen|light|downlight|spotlight|hinge|valve|pump|panel|spindle|slate|tile|alarm|pole|blind|picture|post|step|stair)s|switches|latches|shelves)(?![\\p{L}])`, "iu");
// A note that changes its prices as a whole ("call it eighty for the lot", "ten percent off", "or was it six eighty")
// leaves every bare amount open: without "pounds" said, which figure is the row's price is the builder's to say.
const bareNoteAdjusts = /(?<![\p{L}])(?:off|call (?:it|that|the)|the lot|lot for|all in|altogether|in total|total|totals?|round(?:ed|ing)?|mates'? rates|discount|knock|percent|per cent|honour|or was it|or is it|comes to|so that'?s|that'?s|which is|makes|odd|about|around|roughly|ish|maybe|probably|check|or so)(?![\p{L}])/iu;
/** Where the sentence holding `at` starts. Walks back only to the last stop: one bare amount ends each sentence. */
function bareSentenceStart(text: string, at: number): number {
  let start = at;
  while (start > 0 && !".;!?\n".includes(text[start - 1]!)) start--;
  return start;
}
// Q137 pre-review P1: a small bare number is more often a size, a time or shorthand than pounds. Under £20 is a clock
// time or "fifteen" for fifteen hundred; under £100 on measured work is square metres, metres, rolls or boards; under
// £100 on a big job ("Fit new kitchen, twelve") is thousands. Each stays open.
const bareMeasuredWork = /(?<![\p{L}])(?:til(?:e|es|ed|ing)|floor(?:s|ing)?|walls?|ceilings?|laminate|carpet(?:s|ing)?|vinyl|lino|skirting|coving|architraves?|deck(?:ing)?|patio|paving|turf|lawn|fenc(?:e|es|ing)|gutter(?:s|ing)?|wallpaper(?:ing)?|paper|plaster(?:ing)?|skim(?:ming)?|render(?:ing)?|board(?:s|ing)?|insulat(?:e|ion|ing)|felt(?:ing)?|screed|driveway|drive|path|tarmac|concrete|brick(?:s|work)?|block(?:s|work)?|slabs?|roof(?:ing)?|cladding|hedge|grass|loft)(?![\p{L}])/iu;
const bareBigWork = /(?<![\p{L}])(?:kitchen|bathroom|en-?suite|suite|boiler|combi|heat pump|extension|rewire|re-?wiring|roof|re-?roof|conservatory|loft conversion|central heating|heating system|staircase|stairs|wet ?room|underfloor(?:\s+heating)?)(?![\p{L}])/iu;
// Q137 re-check P1: fitted items are named by their size. A round hundred from 300 to 3,600 on a tray, bath, radiator,
// window, door or worktop is millimetres (a 900 tray,
// a 1700 bath, a 3000 worktop); under £100 on a boiler, charger, shower or TV is kW or inches; 90 to 300 on a cylinder
// or tank is litres. A year ("two thousand and ten", "nineteen ninety") is when it was fitted. Each stays open.
const bareSizedItem = /(?<![\p{L}])(?:trays?|enclosures?|screens?|baths?|radiators?|rads?|worktops?|windows?|doors?)(?![\p{L}])/iu;
const bareKwItem = /(?<![\p{L}])(?:boilers?|combi|chargers?|showers?|tv|telly|televisions?)(?![\p{L}])/iu;
const bareLitreItem = /(?<![\p{L}])(?:cylinders?|tanks?)(?![\p{L}])/iu;
function barePoundsFit(work: string, pounds: number, said: string): boolean {
  if (pounds < 20) return false;
  if (pounds < 100 && (bareMeasuredWork.test(work) || bareBigWork.test(work) || bareKwItem.test(work))) return false;
  if (pounds >= 1950 && pounds <= 2035 && /^\s*(?:two thousand|nineteen|twenty)\b/iu.test(said)) return false;
  if (pounds >= 300 && pounds <= 3600 && pounds % 100 === 0 && bareSizedItem.test(work)) return false;
  if (pounds >= 90 && pounds <= 300 && bareLitreItem.test(work)) return false;
  return true;
}
const bareKey = (said: string) => said.toLowerCase().replace(/[\s-]+/gu, " ").trim();
let bareSaid: ReadonlySet<string> | null = null;
/** The bare spoken amounts in a whole note that are prices, by their words. One phrase said bare somewhere it isn't
 * a price ("Two bedrooms, three.") leaves that phrase open everywhere in the note. */
function bareAmountsOf(text: string): ReadonlySet<string> {
  const yes = new Set<string>(), no = new Set<string>();
  if (bareNoteAdjusts.test(text)) return yes;
  for (const match of text.matchAll(bareClauseAmount)) {
    const said = match[1]!, end = match.index + match[0].length, at = end - said.length, key = bareKey(said);
    const work = text.slice(bareSentenceStart(text, at), at).replace(/,\s*$/u, "").trim();
    const pounds = spokenPounds(said);
    const ok = !!work && !bareCountOrFigure.test(work) && captureWorkClause(work) && !/^\s*\.\./u.test(text.slice(end))
      && pounds !== null && barePoundsFit(work, pounds, said);
    (ok ? yes : no).add(key);
  }
  for (const key of no) yes.delete(key);
  // CW-01: a figure is a price only when it is said once in the whole note, as this one trailing price. Said again
  // anywhere (another trailing price, a size, "£1800", "1,800", after a comma or full stop) it stays open everywhere
  // (Codex Z5-2). Every number in the note is read once as a whole token, so "3001" is not "300"; a decimal counts its
  // whole part, so "1800.5" is a second 1800 (Z5-1); and the counts are kept in maps, one pass each (Z5-3).
  const said = new Map<string, number>();
  for (const [token] of text.matchAll(/\d+(?:[.,]\d+)*/gu)) {
    // A run counts every way it can be read: each part ("1800.5" and "2400,1800" both say 1800; "300,600,900" says 300)
    // and its grouped whole part ("1,800.5" and "£1,800.00" both say 1800), so a repeat is never hidden (Codex Z8).
    const keys = new Set(token.split(/[.,]/u));
    const whole = /^\d{1,3}(?:,\d{3})+/u.exec(token);
    if (whole) keys.add(whole[0].replace(/,/gu, ""));
    for (const key of keys) said.set(key, (said.get(key) ?? 0) + 1);
  }
  const trailing = new Map<string, number>();
  for (const figure of bareFigures(text)) trailing.set(figure.said, (trailing.get(figure.said) ?? 0) + 1);
  for (const [figure, count] of trailing) if (count === 1 && said.get(figure) === 1) yes.add(figure);
  return yes;
}
// CW-01 (UX-1, Ben 18 Dec): "Fit new units 1800." A plain whole figure (2 to 6 digits, no £, unit, rate word or
// decimal) ending a work sentence is the same bare price as Q137's spoken one: pre-filled, never saved without the
// builder's confirm. One fixed rule, under the same guards; the figure must follow a word, not a sign or a number.
// Matched at the figure, never at a run of spaces before it (a scan from every space is quadratic, RT-FIX-21 item 6).
const bareTrailingFigure = /(?<![\d£.,])\d{2,6}(?![.,]\d)(?=[ \t]*(?:[.;!?\n]|$))/gu;
// Anything else that is a number in its sentence (counts, sizes, other figures, "each", "per") leaves it open. Unlike
// the spoken rule, plural work ("Fit new units 1800") is not by itself a count: the figure is asked as the row's price.
const bareFigureCountOrFigure = new RegExp(`\\d|£|(?<![\\p{L}])(?:${numberWord}|hundred|thousand|dozen|pair|couple|each|per|every|several|few|some|all|both)(?![\\p{L}])`, "iu");
// A figure that labels, places or dates something ("unit 12", "flat 40", "at 1800", "fitted in 2010") is not a price.
// "for 240" and words run into "for" or "at" ("atfor 200") are left as today: the figure stays in the line and is asked.
const bareFigureLabel = /(?<![\p{L}])(?:\p{L}*(?:at|for)|by|from|to|until|till|on|in|of|since|room|flat|plot|house|number|no|unit|size|height|width|length|depth|code|ref|model|type|year|mm|cm|m|kw|litres?|inch(?:es)?)[,\s]*$/iu;
function bareFigures(text: string): { said: string; at: number; end: number; work: string; pounds: number }[] {
  const out: { said: string; at: number; end: number; work: string; pounds: number }[] = [];
  for (const match of text.matchAll(bareTrailingFigure)) {
    const said = match[0], at = match.index, end = at + said.length;
    // Only a word, or a word and a comma, then spaces before the figure: "units 1800", "splashback, 350".
    let back = at;
    while (back > 0 && (text[back - 1] === " " || text[back - 1] === "\t")) back--;
    if (back === at && text[back - 1] !== ",") continue;
    if (text[back - 1] === ",") back--;
    if (!/\p{L}/u.test(text[back - 1] ?? "")) continue;
    const before = text.slice(bareSentenceStart(text, at), at);
    const work = before.replace(/,\s*$/u, "").trim();
    const pounds = Number(said);
    if (!work || bareFigureCountOrFigure.test(work) || bareFigureLabel.test(before) || !captureWorkClause(work)) continue;
    if (pounds >= 1950 && pounds <= 2035 || !barePoundsFit(work, pounds, said)) continue;
    out.push({ said, at, end, work, pounds });
  }
  return out;
}
/** True when a saved price cites a bare spoken amount (no "pounds") that this note's reading accepted. */
export function bareAmountPrice(said: string): boolean {
  return !!bareSaid?.size && (/^[\p{L}\s'’-]+$/u.test(said) || /^\d{2,6}$/u.test(said)) && bareSaid.has(bareKey(said));
}
/** Q137 pre-review round 3: a bare amount is pre-filled as pounds but never saved silently; the builder confirms it. */
export const bareAmountQuestion = (said: string, pence: number, description: string) =>
  `You said “${said.trim().slice(0, 80)}” with no pounds. Is that £${String(Math.round(pence / 100)).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")} for “${description.trim().slice(0, 300)}”?`;
export const consecutiveDigitSeparators = /\d[,.]{2,}\d/u;

/** Runs a reader with the note's bare spoken prices known to amounts(), which reads slices of the note. */
export function withBareAmounts<T>(text: string, read: () => T): T {
  // C8: check complete runs once, before either reader can retry a suffix after consecutive separators.
  // RT-01 still treats a single malformed currency literal (e.g. £150..50) as an open price question.
  for (const [run] of text.matchAll(/[£€$]?\d[\d,.]*/gu)) {
    if (consecutiveDigitSeparators.test(run) && !/^[£€$]\d+[,.]{2,}\d+[,.]*$/u.test(run)) {
      throw new CaptureFixtureError("INVALID_FIXTURE_SOURCE");
    }
  }
  const before = bareSaid;
  bareSaid = bareAmountsOf(text);
  try { return read(); } finally { bareSaid = before; }
}
export function amounts(said: string): Amount[] {
  // "Bedroom two £500": a numbered room's ordinal is never part of an amount nor beside one (V2-SQ-L). Same length.
  const value = hideRoomNumbers(said);
  const found: Amount[] = [...value.matchAll(priceLiteral)].map(match => ({ text: match[0], index: match.index,
    pence: exactRate(`£${match[0].replace(/£|,|\s*(?:pounds?|quid)/giu, "")}`) }));
  for (const match of value.matchAll(spokenAmount)) {
    // "twenty pounds and fifty pence": the pence words are part of the same amount.
    const [poundWords, penceWords] = match[0].split(/(?<=pounds|quid)\s+(?:and\s+)?/iu);
    const pounds = spokenPounds(poundWords!);
    const pence = penceWords === undefined ? 0 : spokenPounds(penceWords.replace(/\s+(?:pence|p)$/iu, ""));
    // "one point five pounds", "one million two hundred pounds": only part of the amount was read, so it has no price.
    partialSpokenBefore.lastIndex = match.index;
    // RT-FIX-21 repair 4: a number-word run longer than the read cap is never read from its tail ("a zero thousand … five
    // pounds" is not £5): a number word right before the match leaves the whole amount open.
    // SQ-ST-06: "four hundred and seventty-five pounds": a word glued to the amount by a hyphen is part of it, unread.
    const partial = partialSpokenBefore.test(value) || cappedRunBefore.test(value.slice(Math.max(0, match.index - 24), match.index))
      || /\p{L}-$/u.test(value.slice(Math.max(0, match.index - 2), match.index));
    found.push({ text: match[0], index: match.index,
      pence: partial || pounds === null || pence === null || pence > 99 ? null : pounds * 100 + pence });
  }
  // Q137: a bare spoken amount the whole note marks as a price (withBareAmounts), still after a work phrase here.
  if (bareSaid?.size) for (const match of value.matchAll(bareClauseAmount)) {
    const said = match[1]!, end = match.index + match[0].length, at = end - said.length;
    if (!bareSaid.has(bareKey(said)) || found.some(amount => amount.index < end && at < amount.index + amount.text.length)) continue;
    const work = value.slice(bareSentenceStart(value, at), at).replace(/,\s*$/u, "").trim();
    const pounds = spokenPounds(said);
    if (!work || bareCountOrFigure.test(work) || pounds === null || !barePoundsFit(work, pounds, said)) continue;
    found.push({ text: said, index: at, pence: pounds * 100 });
  }
  // CW-01: a plain trailing figure the whole note marks as a price, still ending a work sentence here.
  if (bareSaid?.size) for (const figure of bareFigures(value)) {
    if (!bareSaid.has(figure.said) || found.some(amount => amount.index < figure.end && figure.at < amount.index + amount.text.length)) continue;
    found.push({ text: figure.said, index: figure.at, pence: figure.pounds * 100 });
  }
  // "half a thousand pounds", "between 400 and 500 pounds", "four to five hundred pounds": only part of what was said is an amount.
  // Unread number guard: "one thousand and a hundred pounds", "fifty pounds and five": a number said next to the amount
  // but outside it means the amount was read in part, so it has no price.
  for (const amount of found) if (readInPartAt(value, amount.index, value.slice(amount.index + amount.text.length))) amount.pence = null;
  return found.sort((a, b) => a.index - b.index);
}
// A fraction, multiplier or range word right before an amount. The price stays open; the parser never works out the figure.
const fractionOrRange = new RegExp(`(?:\\b(?:half|halves|quarters?|thirds?|couple|few)(?:\\s+of)?(?:\\s+an?)?|\\bbetween\\b[^.;!?]{0,60}?\\band|(?:\\d|£|\\b(?:${numberWord}|hundred|hunner|thousand|grand|k))\\s*(?:-|–|—|to|or))\\s*$`, "iu");
// Desktop review #1307 round 4: the dialect join "an'" guards like "an" ("one thousand an' a hunner pounds" stays open).
// Q136-F1: a recogniser's "and" heard as "in" or "'n'" ("two hundred in fifty pounds") is the same join.
const unreadBefore = new RegExp(`${unreadNumber}(?:[\\s-]+(?:and|a|an['’]?|of|in|['’]?n['’]?))*[\\s-]*$`, "iu");
const unreadAfter = new RegExp(`^(?:[\\s-]+(?:and|a|an['’]?|of)(?![\\p{L}]))*[\\s-]+${unreadNumber}`, "iu");
// Sticky lookbehind starts at the amount and reads its suffix guards backwards. The old
// unanchored forward searches retried every earlier position for each price in a long note.
// Keep the complete grammar (including unbounded whitespace/connectors), with no window.
const fractionBeforeAt = new RegExp(`(?<=${fractionOrRange.source.slice(0, -1)})`, "iuy");
const unreadBeforeAt = new RegExp(`(?<=${unreadBefore.source.slice(0, -1)})`, "iuy");
function readInPartAt(value: string, at: number, after: string): boolean {
  fractionBeforeAt.lastIndex = unreadBeforeAt.lastIndex = at;
  return fractionBeforeAt.test(value) || unreadBeforeAt.test(value) || unreadAfter.test(after);
}
/**
 * The one unread-number guard, for line prices and for room and whole-job totals alike: true when the words just
 * before or after an amount are a fraction, range, multiplier or another number ("a quarter of a thousand pounds",
 * "one million two hundred pounds", "fifty pounds and five"). The amount was then read in part, so it has no price.
 */
export function readInPart(before: string, after: string): boolean {
  return readInPartAt(before, before.length, after);
}
/** A rate qualifier right after an amount: "a/an/per <noun>" (group 1 is the noun) or "each". The amount is then a rate. */
const rateQualifier = /^[\s,]*(?:(?:\/\s*|(?:per|an?)\s+)((?:(?:square|linear)\s+)?[\p{L}²2-]+)(?![\p{L}])|(?:each|apiece)(?![\p{L}]))/iu;
export function rateAfter(after: string): RegExpExecArray | null {
  return rateQualifier.exec(after);
}
// The other end of a range or alternative said after the amount: "£400 to £500", "fifty pounds or sixty".
const rangePhrase = `(?:\\d[\\d,.]*|(?:a|${numberWord})(?:[\\s-]+(?:(?:and|an['’]?)\\s+)?(?:${numberWord}|hundred|hunner|thousand)){0,12})`;
// Only an amount counts as the other end: "to a high standard" or "to one coat" is not a range. A bare number counts
// at the end of the clause or before the total words ("five hundred pounds or six for the whole job").
const rangeAfter = new RegExp(`^\\s*(?:-|–|—|to|or)\\s*(?:£\\d|${rangePhrase}\\s*(?:pounds|quid|k|grand|hundred|hunner|thousand)(?![\\p{L}])|${rangePhrase}\\s*(?:$|(?=(?:for|all in|in total|altogether)(?![\\p{L}]))))`, "iu");
// A hedge word qualifying the amount itself: "about 500", "roughly £500", "500 or so". "Tile around the bath" is a place.
const hedgeWords = "about|around|roughly|approximately|approx|say|reckon|maybe|give or take|call it|ballpark|somewhere near|in the region of|circa|probably|(?:an?\\s+)?estimate(?:d)?(?:\\s+of)?|(?:a\\s+)?budget of|allow|allowance(?: of)?|provisionally";
const hedgeBefore = new RegExp(`\\b(?:${hedgeWords})\\.?[\\s,]*$`, "iu");
// A negated figure is a rejected price even when the rest of the sentence is unclear.
const negatedFigureBefore = /\b(?:is|are|was|were)(?:n['’]?t|\s+not)\s*$/iu;
const hedgeAfter = new RegExp(`^[\\s,]*(?:-?ish\\b|or so\\b|(?:${hedgeWords})(?![\\p{L}]))`, "iu");
const leadingOfferApproval = /^\s*(?:pending|subject\s+to)\s+(?:approval|confirmation)\s*,/iu;
// Also used by clause splitting: a verb inside a condition is not another work item.
export const priceCondition = /\b(?:if|unless|provided|subject to|pending\s+(?:approval|confirmation)|depending on|depends (?:on|what|whether)|(?:might|may|could)\s+(?:be|cost|come\s+to)|assuming|conditional on)\b/iu;
const nonPriceWords = /[%€$]|\b(?:percent|euros?|dollars?|cashback|discount|deposit of|paid\b[^;!?\n]*\balready|day rate|rate of)\b|\bminus the deposit\b/iu;
// A limit, floor or credit around the amount (V2-SQ-M): a ceiling, a floor or a credit is never a fixed price, and a
// credit is never read as a charge or worked out as a negative one; the builder is asked. "Paint the ceiling - £200"
// (a dash with a space after it) is punctuation; "-£50" and "−£50", with the sign against the amount, are a minus.
const limitBefore = /(?:(?<![\p{L}])(?:up\s+to|at\s+(?:the\s+)?(?:most|least|maximum|minimum|max|min)|no\s+(?:more|less|higher|lower|greater)\s+than|not\s+(?:more|less)\s+than|not\s+(?:over|exceeding)|(?:a\s+|the\s+)?(?:maximum|minimum|max|min)(?:\s+(?:price|cost|charge|budget|spend))?(?:\s+of)?|capped\s+at|starting\s+(?:at|from)|(?:take|knock)\s+off|deduct(?:ion)?(?:\s+of)?|discount(?:\s+of)?|minus(?:\s+the)?|less|rebate(?:\s+of)?|refund(?:\s+of)?|back\s+for|(?:a\s+)?credit(?:\s+of)?|under|below|over|above)\s*|(?:^|\s)[-–]|−\s*|\(\s*)$/iu;
const limitAfter = /^\s*(?:[-–−)]|(?:pounds?\s+|quid\s+)?(?:minimum|maximum|min|max|tops|at\s+(?:the\s+)?(?:most|least)|or\s+(?:less|more|under|over|below|above|thereabouts)|credit(?:ed)?|off(?:\s+(?:the\s+)?(?:bill|price|total|invoice|quote))?|discount|rebate|refund(?:ed)?|back)(?![\p{L}]))/iu;
// A price reported from another quote or a past job cannot set this quote's price.
// Match the words immediately around this amount so a separately stated current price can still be used.
const reportedPriceBefore = /\b(?:(?:another|a different|the other|(?:the|their) (?:previous|old)|a local|the customer['’]s)\s+(?:[\p{L}-]+\s+){1,2}(?:(?:has|had)\s+)?(?:already\s+)?(?:quoted|charged|billed)(?:\s+(?:us|them|me|the customer))?|last\s+(?:year|month|time|week)\s+(?:we|I)\s+(?:charged|quoted|billed)|(?:old|previous)\s+(?:invoice|quote|estimate)\s+(?:shows|says|was|came to))(?:\s*:)?\s*$/iu;
const reportedPriceAfter = /^\s*(?:by\s+(?:another|a different|the previous)\s+(?:builder|firm|company|plumber|electrician)|(?:(?:all\s+in|in\s+total)\s+)?(?:for|on)\s+(?:our|the|a)\s+(?:last|previous|different)\s+job)\b/iu;
// Background money is attached to its reporting subject or price noun, not every mention of a
// supplier, customer or old object. Keep the window local: a new speaker/work clause owns its price.
const referenceSubject = String.raw`(?:(?:the|a|an|their|his|her|our|another|other)\s+)*(?:(?:kitchen|flooring|door|concrete|board)\s+)?(?:neighbou?r|merchant|supplier|insurer|insurance\s+schedule|shop|company|firm|builder|fitter|plasterer|decorator|painter|plumber|roofer|electrician|sparky|bloke|customer|client|someone)(?:['’]s)?`;
const referenceReport = new RegExp(String.raw`^\s*${referenceSubject}\b(?:(?!\b(?:I|we|my|our)\b)[^;.!?£\d]){0,150}\b(?:said|says|reckons?|wanted|quoted|quote|charged|charges|allows?|allowed|allowance|cost|paid|paying|got|had|mentioned|remembers|invoice|estimate|budget|has|was|is)\b[^;.!?£\d]{0,35}$`, "iu");
const historicPriceNoun = /\b(?:(?:old|previous|earlier|original|last\s+(?:year|month|week|time)['’]?s?)\s+(?:[\p{L}’'-]+\s+){0,4}(?:quote|price|estimate|figure|invoice)|(?:quote|price|estimate|figure)\s+(?:[\p{L}’'-]+\s+){0,3}(?:originally|previously)|comparison)\s+(?:(?:was|is|of|at|quoted|only|for|the|a)\s+)*$/iu;
const referencePriceTail = new RegExp(String.raw`^\s*(?:is|was)\s+(?:the\s+)?${referenceSubject}\s+(?:own\s+)?(?:figure|price|quote|estimate|budget)\b|^\s*(?:figure|price|quote|estimate)\s+(?:was|is)\s+(?:only\s+)?(?:a\s+)?(?:previous|old|earlier)\b`, "iu");
const excludedReferenceTail = /^\s*(?:[\p{L}’'-]+\s+){0,3}(?:quote|price|figure|estimate)\b[^;.!?£\d]{0,100}\b(?:is\s+(?:forbidden|not\s+ours)|out)\s*[.!]?$/iu;
// A quote explicitly located elsewhere describes other work, even when its amount comes first.
const elsewhereReferenceTail = /^\s*(?:quote|price|figure|estimate)\b[^;.!?£\d]{0,100}\belsewhere\s*[.!]?$/iu;
// A quoted listing explicitly dismissed as another job cannot price this job. Keep the
// dismissal inside this amount's clause. An explicit "for ours" restart also ends the rejected
// job reference in unpunctuated speech; later current amounts are checked on their own clauses.
const quotedReferenceBefore = /\b(?:listing|quote|quotation|estimate|advert(?:isement)?|brochure)\b[^;.!?£\d]{0,100}$/iu;
const rejectedJobAfter = /^[^;.!?£\d]{0,160}\b(?:but\s+)?(?:that['’]s|that\s+is|this\s+is|it['’]s|it\s+is)\s+not\s+(?:our|my|this|the\s+current)\s+job(?:\s*[.!]?$|(?=\s+for\s+ours\b))/iu;
const backgroundPrice = (before: string, after: string) => referenceReport.test(before)
  || quotedReferenceBefore.test(before) && rejectedJobAfter.test(after)
  || historicPriceNoun.test(before) || referencePriceTail.test(after) || elsewhereReferenceTail.test(after)
  || /^(?:\s*(?:a|an)|\s*keep\s+the)\s*$/iu.test(before) && excludedReferenceTail.test(after);
const purchasedBefore = /\bthe (?:customer|client|owner) (?:already )?bought ((?:the|a|an) [\p{L}-]+(?: [\p{L}-]+){0,4}) for\s*$/iu;
// Both "before" patterns are anchored at the end and only span a few words, so they read the last 400 characters, cut
// at a word break (#1260: on a 50,000-character note, re-reading every whole prefix made one reading take seconds).
const endWords = (before: string) => {
  if (before.length <= 400) return before;
  const end = before.slice(before.length - 400);
  return /\s/u.test(before[before.length - 401]!) ? end : end.replace(/^\S*/u, "");
};
const reportedPrice = (before: string, after: string) => {
  const end = endWords(before);
  return reportedPriceBefore.test(end) || reportedPriceAfter.test(after) || purchasedBefore.test(end);
};
// “The basin advertised online for £95” quotes the item; “individually for £95” omits the count.
// These are the words immediately before a price, so separately named work keeps its own price.
const supplierPriceLead = /\b(?:sells?|retails?|lists?|advertises?|offers?|advertised|listed|marketed|retailed|billed|bought|charged|costs?|ordered|paid|priced|purchased|quoted|sold|supplied|valued)(?:\s+(?:it|them|us|me|online|in[- ]store|on sale|by\s+(?:[\p{L}-]+\s+){0,3}[\p{L}-]+))?\s+(?:at|for)\s*$/iu;
const tentativePriceLead = /\b(?:as\s+(?:an?\s+)?(?:rough\s+)?(?:estimate|guide)|at\s+a\s+(?:rough\s+)?guess|as\s+a\s+ballpark|in\s+the\s+region\s+of|(?:individually|separately|apiece|each|per\s+(?:item|unit)))(?:\s+(?:at|for|of))?\s*$/iu;
// A pronoun immediately after the price can exclude that very offer. A timing remark about an
// agreed job ("not doing that today") only withdraws the price when the work itself was hypothetical.
const offQuoteAfter = /^\s*(?:but\s+)?leave\s+(?:that|this|it)\s+off\s+(?:the|this|our)\s+quote\b/iu;
const couldDoWork = /^(?:(?:i|we)\s+)?could\s+/iu;
const declinedToday = /^\s*(?:but\s+)?(?:we(?:['’]?re|\s+are)|i(?:['’]?m|\s+am))\s+not\s+doing\s+(?:that|this|it)\s+today[.!?\s]*$/iu;
/**
 * The one place that holds every said-amount guard, for line prices (plainPrice) and room and whole-job totals alike.
 * `before` and `after` are the words of the same clause either side of the amount. The amount stays open, and is asked
 * about, when: it was read in part (readInPart); pence words or a "p" amount sit beside it (loosePence); a number
 * follows it (numberAfter); the other end of a range or alternative follows it (rangeAfter: "or six hundred");
 * a hedge word qualifies it ("about 500", "500 or so"); a limit, floor or credit word qualifies it ("up to £200",
 * "£200 minimum", "take off £50", "-£50", "(£50)", "£50-", "£50 off the bill"); invisible format characters
 * occur in its clause (except before its leading text; never stripped from the source); a spoken correction retracts it; or a rate qualifier follows it (rateAfter).
 * Line prices read "each" and "per door" rates themselves, so plainPrice passes rates "line" and only the rest apply.
 */
export function saidAmountOpen(before: string, after: string, rates: "open" | "line" = "open", unit?: string | null): boolean {
  // RT-FIX-21 repair 3 (SQK-10): "three hundred n fifty pounds": number words joined by n / & are not read, so open.
  if (new RegExp(`\\b(?:${numberWord}|hundred|thousand)\\s*(?:n|&|['’]n['’]?|an)\\s*$`, "iu").test(before)) return true;
  const fitted = confirmedFittedItem(before, after);
  after = after.replace(/^[\s,]+/u, " ");
  // A prefix before a work/title/room clause is harmless, even when the numeric checker includes the title.
  // Keep a prefix directly beside the amount, and every invisible character inside the clause or amount.
  const content = before.slice(leadingContentOffset(before));
  const priceBefore = /^\p{L}/u.test(content) ? content : before;
  const rate = rateAfter(after);
  const normalUnit = (word: string) => word.toLowerCase().replace(/^(?:square met(?:re|er)s?|m2|m²)$/u, "m²")
    .replace(/^(?:linear )?met(?:re|er)s?$/u, "m").split(/\s+/u).at(-1)!;
  const rateOpen = !!rate && (unit !== undefined ? !!rate[1] && rate[1].toLowerCase() !== "piece" && (!unit || !(sameUnit(normalUnit(unit), normalUnit(rate[1]))
      || normalUnit(unit) === "m²" && normalUnit(rate[1]) === "m"))
    : rates === "open" || /^(?:days?|hours?)$/iu.test(rate[1] ?? "") || /^\s*\//u.test(after));
  return offQuoteAfter.test(after) || declinedToday.test(after) && couldDoWork.test(priceBefore)
    || reportedPrice(before, after) || backgroundPrice(before, after) || supplierPriceLead.test(before) || tentativePriceLead.test(before)
    || unverifiedNamedPrice(fitted ? before.slice(fitted.start) : before, after)
    || priceCondition.test(before) || priceCondition.test(after) || nonPriceWords.test(`${before} ${after}`)
    || /^[km½]/iu.test(after) || /[€$]\s*$/u.test(before)
    || spokenCorrection.test(before) || spokenCorrection.test(after) || readInPart(before, after) || loosePence.test(`${before} ${after}`) || numberAfter.test(after) || rangeAfter.test(after)
    || invisibleFormat.test(priceBefore) || invisibleFormat.test(after)
    || /^\s+the lot\b/iu.test(after)
    || negatedFigureBefore.test(before) || hedgeBefore.test(before) || hedgeAfter.test(after) || limitBefore.test(before) || limitAfter.test(after) || rateOpen;
}
// "plus VAT", "inc VAT", "ex VAT": VAT words never change the stated number, and VAT is asked about, not worked out.
const vatTail = "(?:\\s+(?:plus|\\+|inc|incl|including|inclusive\\s+of|ex|excl|excluding|exclusive\\s+of|no)\\.?(?:\\s+vat)?)";
// RT-FIX-21 P1-2: VAT-inclusive words after a price (a gross figure).
// RT-FIX-21 repair 5 (#1132 P1-8): the leading run starts only where whitespace starts, so a long run is scanned once.
export const grossVat = /(?<![\s,])[\s,]*\b(?:(?:inc|incl)\.?|including|inclusive\s+of|with|which\s+includes?|includes?|plus\s+vat\s+included)\s+(?:the\s+)?(?:vat|v\.\s?a\.\s?t\.?)(?![\p{L}])|(?<![\s,])[\s,]*\bvat\s+(?:inc(?:l|luded|lusive)?)\b/iu;
/** VAT words said before the amount ("including VAT for £300", "with VAT it comes to £360"). */
export const grossVatBefore = /\b(?:(?:inc|incl)\.?|including|inclusive\s+of|with|which\s+includes?|includes?)\s+(?:the\s+)?(?:vat|v\.\s?a\.\s?t\.?)(?![\p{L}])/iu;
/** "All prices include VAT": every price said is gross. */
const listedPricesGross = new RegExp([
  // RT-FIX-21 repair 5 (#1132 P1-2): "Prices inc VAT", "All prices quoted include VAT", "That all includes VAT".
  String.raw`\b(?:all\s+)?(?:(?:the\s+|my\s+|our\s+)?prices?|figures?|everything|all\s+of\s+that|those|(?:that|it|this)\s+all)\s+(?:(?:quoted|given|said|above|here)\s+)?(?:are\s+|is\s+|all\s+)?(?:(?:inc|incl)\.?|include|includes|including|inclusive\s+of|with)\s+(?:the\s+)?(?:vat|v\.\s?a\.\s?t\.?)(?![\p{L}])`,
  // "All prices are VAT inclusive".
  String.raw`\b(?:(?:the\s+|all\s+)?prices?|figures?|everything)\s+(?:(?:quoted|given)\s+)?(?:are\s+|is\s+)?(?:vat|v\.\s?a\.\s?t\.?)\s*-?\s*inclusive\b`,
  // A total said including VAT: the line prices that make it up include VAT too.
  String.raw`\b(?:in\s+total|total|altogether|all\s+in|comes?\s+to|adds?\s+up\s+to)\b[^.!?;]{0,40}?\b(?:(?:inc|incl)\.?|including|inclusive\s+of)\s+(?:the\s+)?vat\b`,
  String.raw`\b(?:(?:inc|incl)\.?|including|inclusive\s+of)\s+(?:the\s+)?vat\s+(?:in\s+total|altogether|all\s+in|overall)\b`,
].join("|"), "iu");
// #1132 pre-review 7309821189 P1-6, general fail-safe: VAT-inclusive words anywhere that do not follow an amount ("All
// inc VAT.", "Everything I've quoted includes VAT", "VAT is included in all prices", "£300 and £200, both including VAT",
// "ITEM: Fit door including VAT | £120") make every price gross, so each is asked about and none is kept as net. Words
// right after an amount ("£120 including VAT") stay with that one price. Every part is bounded: no nested repetition.
const grossVatWords = /\b(?:inc|incl|including|inclusive\s+of|includes?|included|with)\.?\s{1,3}(?:the\s{1,3})?(?:vat|v\.\s?a\.\s?t\.?)(?![\p{L}])|\b(?:vat|v\.a\.t\.?)\s{1,3}(?:(?:is|are)\s{1,3}(?:all\s{1,3})?)?(?:inc|incl|included|inclusive|includes?)\b/giu;
const amountJustBefore = new RegExp(`(?:[£€$]\\s?\\d[\\d,]{0,15}(?:\\.\\d{1,2})?|\\d[\\d,]{0,15}(?:\\.\\d{1,2})?\\s?(?:k|pounds?|quid)?|\\b(?:${numberWord}|hundred|thousand|grand)(?:\\s(?:pounds?|quid))?)[\\s,]{0,3}(?:(?:for|at)\\s)?$`, "iu");
export const allPricesGross = {
  test(text: string): boolean {
    if (listedPricesGross.test(text)) return true;
    grossVatWords.lastIndex = 0;
    for (let found = grossVatWords.exec(text); found; found = grossVatWords.exec(text))
      if (!amountJustBefore.test(text.slice(Math.max(0, found.index - 32), found.index))) return true;
    return false;
  },
};
export const grossQuestion = (said: string) => `You said “${said.replace(/^[\s,]*(?:(?:for|at)\s+)?/iu, "").trim().slice(0, 300)}” including VAT. Confirm the price before VAT.`;
const vatWords = /\bvat\b|\b(?:inc|incl|ex|excl)\.?$/iu;
// Continuous speech has no punctuation, so a new work item also starts at one of these verbs
// unless the word before it ties it to the clause (for example "the", "to" or "and").
export const spokenVerb = /^(?:strip|rip|remove|fit|install|hang|paint|plaster|skim|tile|lay|build|replace|repair|fix|wire|plumb|prepare|sand|prime|clear|supply|render|decorate|re-?hang|re-?fit)\b/iu;
// RT-FIX-21 repair 5 (#1160 P2): spoken -ing and phrasal work verbs start the next item only after a priced clause
// ("tiling the floor two hundred pounds tiling the walls …"); "we're fitting a new worktop" stays one clause.
const pricedNextVerb = /^(?:(?:tiling|painting|plastering|fitting|laying|replacing|stripping|skimming|sanding|rendering|decorating)\s+(?:the|a|an|new|old)|(?:board|boarding|take|taking|rip|ripping)\s+(?:out|up|down|off)\s+(?:the|a|an|all|old))\b/iu;
// A forward withdrawal starts at its subject, before a priced-next verb such as “take out” can split it.
const negativeSubject = String.raw`(?:we|they|i|you|he|she|(?:the\s+)?(?:client|customer|owner))`;
const negativeIntention = String.raw`(?:(?:we|they|you)(?:['’]re|\s+are)|i(?:['’]m|\s+am))\s+not|(?:we|they|you)\s+aren['’]?t`;
const negativeModal = String.raw`(?:do(?:es)?\s+not|do(?:es)?n['’]?t|cannot|can['’]?t|will\s+not|won['’]?t)`;
const forwardWithdrawal = new RegExp(String.raw`^(?:(?:${negativeIntention})\s+(?:going\s+to\s+)?|(?:(?:we|they|you|i)\s+have\s+)?not\s+going\s+to\s+|(?:${negativeSubject}\s+)?${negativeModal}\s+(?:(?:want\s+(?:us|me)|need|want)\s+to\s+)?)`, "iu");
function withdrawnAction(value: string): string | null {
  const cue = forwardWithdrawal.exec(value);
  if (!cue) return null;
  const work = value.slice(cue[0].length);
  return workClause(work, true) ? work : null;
}
const excludesWork = (value: string) => negatedWork.test(value) || ownWithdrawal.test(value) || withdrawnAction(value) !== null;
export const tiedBefore = /(?:^|\s)(?:the|a|an|to|and|or|of|for|with|then|will|can|please|also|we|i|you|need|needs|want|wants|and\s+then|be|is|are|it|them|old|new|existing|fresh|wet|loose|damaged|broken|all|any|some|more)$/iu;
// Q132: the two checks above read only what they need, so a long run-on clause is never re-read at every position.
// Same answers as tiedBefore.test(text.slice(start, i)) and visibleWorkText(text.slice(start, i)).trimEnd().split(/\s+/u)
// .length >= 2: every tiedBefore word is letters only, preceded by whitespace or the clause start, so only the last run of
// letters (and the character before it) can match.
export function tiedBeforeAt(text: string, start: number, i: number): boolean {
  let from = i;
  while (from > start && i - from <= 12 && /\p{L}/u.test(text[from - 1]!)) from--;
  if (from > start && i - from > 12) return false;
  return tiedBefore.test(text.slice(from > start ? from - 1 : start, i));
}
// The clause holds two visible words once some visible non-space, then a space, then a non-space have been said; that
// point never moves as the clause grows. Next-space and next-non-space tables are built once per note (linear).
const invisibleChar = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
let wordTables: { text: string; nextSpace: Int32Array; nextWord: Int32Array } | undefined;
export function twoVisibleWords(text: string, start: number, i: number): boolean {
  // A cut inside a surrogate pair is rare enough to read the old way.
  if (/[\uD800-\uDBFF]/u.test(text[i - 1] ?? "") || /[\uDC00-\uDFFF]/u.test(text[start] ?? "")) {
    return visibleWorkText(text.slice(start, i)).trimEnd().split(/\s+/u).length >= 2;
  }
  if (wordTables?.text !== text) {
    const n = text.length;
    const nextSpace = new Int32Array(n + 1).fill(n);
    const nextWord = new Int32Array(n + 1).fill(n);
    for (let k = n - 1; k >= 0; k--) {
      nextSpace[k] = nextSpace[k + 1]!;
      nextWord[k] = nextWord[k + 1]!;
      const unit = text.charCodeAt(k);
      if (unit >= 0xdc00 && unit <= 0xdfff && k > 0 && text.charCodeAt(k - 1) >= 0xd800 && text.charCodeAt(k - 1) <= 0xdbff) continue;
      const ch = String.fromCodePoint(text.codePointAt(k)!);
      if (invisibleChar.test(ch)) continue;
      if (/\s/u.test(ch)) nextSpace[k] = k; else nextWord[k] = k;
    }
    wordTables = { text, nextSpace, nextWord };
  }
  const { nextSpace, nextWord } = wordTables;
  const first = nextWord[start]!;
  if (first >= text.length) return false;
  const gap = nextSpace[first]!;
  if (gap >= text.length) return false;
  return nextWord[gap]! < i;
}
// RT-FIX-21 repair 5 (#1132 P1-8): one whitespace run between the figure and its tail, so a long run is scanned once.
// H1 SQ-04: a digit run is tried from its first digit only (?<!\d[,.]?), so a long "1,1,1,…" run is linear, not quadratic.
const wholeJobTail = new RegExp(`(?:£?(?<!\\d[,.]?)\\d[\\d,.]*(?:\\s*(?:pounds|quid))?|(?:a|${numberWord})(?:[\\s-]+(?:and\\s+)?(?:${numberWord}|hundred|thousand)){0,12}\\s+(?:pounds|quid))\\s+(?:for the whole job|for the lot|for everything|all in|in total|altogether)$`, "iu");

/** Normalize once, retaining raw offsets. Full suffixes keep arbitrarily spaced/format-obscured
 * words and correction cues exact; a fixed window can cut any of those predicates in half.
 * Callers mark these suffixes already visible so recognition never renormalizes a growing tail.
 */
export function plainRecognition(text: string) {
  let visible = "";
  const offsets = new Uint32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    offsets[i] = visible.length;
    const char = String.fromCodePoint(text.codePointAt(i)!);
    const hidden = invisibleFormat.test(char);
    if (!hidden) visible += char;
    if (char.length === 2) offsets[++i] = visible.length - (hidden ? 0 : 1);
  }
  offsets[text.length] = visible.length;
  // trimStart must also be constant time for a suffix inside a long whitespace run.
  const content = new Uint32Array(visible.length + 1);
  content[visible.length] = visible.length;
  for (let i = visible.length - 1; i >= 0; i--) content[i] = /\s/u.test(visible[i]!) ? content[i + 1]! : i;
  const at = (from: number) => content[offsets[from]!]!;
  const clauseTotals = new Uint8Array(visible.length + 1);
  for (const clause of visible.matchAll(/[^,;.!?\r\n]+/gu)) {
    // Cutting a suffix can create the cue's leading word boundary ("xaltogether" ->
    // "altogether"). Its trailing boundary is checked against this exact clause.
    let lastComplete = -1;
    for (const cue of clause[0].matchAll(new RegExp(`(?=(${total.source.slice(2)}))`, "giu"))) {
      const end = clause.index + cue.index;
      if (!/\w/iu.test(clause[0][cue.index - 1] ?? "")) lastComplete = end;
      else clauseTotals[end] = 1;
    }
    if (lastComplete >= 0) clauseTotals.fill(1, clause.index, lastComplete + 1);
  }
  // RT-FIX-21: run-on speech that leads two or more stretches with a bare room word ("kitchen fit …, bathroom tile …")
  // uses those words as room breaks; one room word on its own, or any spoken correction, keeps the earlier reading.
  const unpunctuated = unpunctuatedSpeech(text);
  let leads = 0;
  if (unpunctuated) for (const room of visible.matchAll(new RegExp(`(?<![\\p{L}])${roomPart}(?![\\p{L}])\\s+`, "giu"))) {
    if (/\b(?:in|on|the|my|your|their|our)\s+$/iu.test(visible.slice(Math.max(0, room.index - 8), room.index))) continue;
    if (spokenVerb.test(visible.slice(room.index + room[0].length, room.index + room[0].length + 60))) leads++;
  }
  // RT-FIX-21 repair 1 (P1-7): the room-break check asks whether a stretch holds a price; answer from one pass over
  // the amounts, never by re-reading every prefix.
  const said = amounts(text).map(amount => ({ start: amount.index, end: amount.index + amount.text.length })).sort((a, b) => a.start - b.start);
  const pricedBetween = (from: number, to: number) => {
    let lo = 0, hi = said.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (said[mid]!.start < from) lo = mid + 1; else hi = mid; }
    return lo < said.length && said[lo]!.end <= to;
  };
  return { unpunctuated, roomLeads: leads >= 2 && !new RegExp(spokenCorrection.source, "iu").test(visible), pricedBetween, next: (from: number) => visible.slice(at(from)), totalAt: (from: number) => !!clauseTotals[at(from)] };
}

const spokenRoomJoin = new RegExp(`^(\\s+(?:and\\s+)?)in\\s+(?:the\\s+)?${roomPart}(?![\\p{L}])\\s+`, "iu");
const namedCorrection = /^actually\s+(?:the\s+)?[\p{L}]+(?:\s+[\p{L}]+){0,5}\s+should\s+be\b/iu;

/**
 * RT-FIX-19 round 10 (pre-review 7310926890): a cancellation's list of names stays in one clause ("Cancel the door and
 * the roof then fit a fence"), only when the withdrawal verb leads its clause (after a sentence mark, a price or a filler,
 * never "don't forget" or "strip out and scrap"), the join is not "then", and the next words are a bare named target
 * with no amount. Bounded: 80 characters back, 120 ahead.
 */
function cancelListContinues(text: string, i: number, start: number, separator: string, next: string): boolean {
  // The cheap, bounded checks first: most boundaries have no withdrawal verb in the last 80 characters.
  if (/^[\s,]*(?:and\s+)?(?:then|next)\b/iu.test(separator.trim())) return false;
  const from = Math.max(start, i - 80), window = text.slice(from, i);
  const cancel = [...window.matchAll(/\b(?:cancel|scratch|scrap|forget(?:\s+about)?)\s+(?:the|that|this|those|them|it|my|our)\b/giu)].at(-1);
  if (!cancel || amounts(window.slice(cancel.index)).length
    || !/(?:^|[,;.!?]|\d|\b(?:pounds|quid|oh|um|er|erm|so|just|actually|please|right|okay|ok|now))\s*$/iu.test(text.slice(Math.max(0, from - 40), from + cancel.index))) return false;
  // Only a bare named target ("the roof"): some callers see the clause with its amount already taken out.
  const name = text.slice(i + separator.length, i + separator.length + 120).split(/[,;.!?]|\s+(?:then|and|next|also)\s+/iu, 1)[0]!;
  const ahead = next.slice(0, 120);
  return /^\s*(?:the|that|this|those|these|my|our|them|it)\s+\p{L}/iu.test(name) && !amounts(name).length
    && !/^(?:then|next|also)\b/iu.test(ahead) && !spokenVerb.test(ahead) && !/^in\s+(?:the\s+)?\p{L}/iu.test(ahead);
}

// A spoken move to another room belongs with the following instruction. The recogniser may omit the comma.
const roomMove = /^(?:,\s*|\s+)(?:and\s+then|then|and|next)\s+(?:upstairs|downstairs)\s+(?=(?:in|on)\s)/iu;
const movementLocation = new RegExp(`^(?:in|on)\\s+(?:the\\s+)?${roomPart}(?![\\p{L}])[,\\s]+`, "iu");

/** The draft's next-item boundary length, or zero. Shared with numeric checks and total clauses. */
export function plainItemBoundary(text: string, i: number, start: number,
  isNext: (value: string, from: number) => boolean = value => workClause(value, true),
  recognition?: ReturnType<typeof plainRecognition>): number {
  const nextAt = (from: number) => recognition ? recognition.next(from) : visibleWorkText(text.slice(from));
  const char = text[i] ?? "";
  if (char === "," && i - start < 80 && leadingOfferApproval.test(text.slice(start, i + 1))) return 0;
  // A named correction may target earlier work, leaving this clause's price intact.
  if (/\s/u.test(char) && (i === 0 || !/\s/u.test(text[i - 1]!)) && namedCorrection.test(nextAt(i + 1))) return 1;
  // RT-FIX-21 repair 5 (#1160 P2): after a clause that already holds a price, "and also", "also", "as well as", "plus",
  // "and, um," or a plain comma / "and" before more work or a short priced item ("a toilet for £200", "two switches at
  // £40 each") starts the next item, so each job gets its own row. "plus VAT" / "plus materials" never do.
  if ((char === "," || /\s/u.test(char) && !/\s/u.test(text[i - 1] ?? " ")) && i > start) {
    // A recogniser may supply a final full stop or commas elsewhere while joining these two clauses.
    const move = roomMove.exec(text.slice(i, i + 150));
    if (move && (recognition ? recognition.pricedBetween(start, i) : amounts(text.slice(start, i)).length > 0)) {
      const following = nextAt(i + move[0].length);
      const room = movementLocation.exec(following);
      if (room) {
        const instruction = following.slice(room[0].length);
        if (workClause(instruction, true) || excludesWork(instruction)
          || /^(?:reseal|resealing|service|silicone)\s+(?:the|a|an)\b/iu.test(instruction)) return move[0].length;
      }
    }
    const negativeJoin = /^(?:,\s*|\s+)(?:(?:and\s+then|then|next|also|and|but)\s+)?/iu.exec(text.slice(i))!;
    if (withdrawnAction(nextAt(i + negativeJoin[0].length))
      && (recognition?.pricedBetween(start, i) || captureWorkClause(text.slice(start, i)))) return negativeJoin[0].length;
    const join = pricedJoin.exec(text.slice(i, i + 40));
    if (join && (recognition ? recognition.pricedBetween(start, i) : amounts(text.slice(start, i)).length > 0)) {
      const next = nextAt(i + join[0].length);
      // RT-FIX-19 round 9 merge (round 10 rules): never inside a cancellation's list of names ("… cancel the door and the roof then …").
      const inCancelList = cancelListContinues(text, i, start, join[0], next);
      if (!inCancelList && !startsWithCorrection(next) && !notAnItem.test(next) && !/^(?:then|next)\b/iu.test(next) && (isNext(next, i + join[0].length) || ellipticalItem.test(next))) return join[0].length;
    }
  }
  // Room joins belong to the following work, never the previous description. Only
  // whitespace starts these joins, keeping recognition linear on long captures.
  if (/\s/u.test(char) && !/\s/u.test(text[i - 1] ?? " ") && recognition?.unpunctuated) {
    const tail = text.slice(i);
    const join = /^(?:\s+(?:and\s+then|then|next|also)\s+)/iu.exec(tail);
    if (join && !startsWithCorrection(nextAt(i + join[0].length))) {
      const next = nextAt(i + join[0].length);
      // A bare room after uncertain/corrected speech still belongs to the old
      // boundary at its work verb. Do not extend an existing priced work span.
      const roomWork = captureWorkClause(next, true)
        && !spokenCorrection.test(text.slice(start, i)) && !/\bcall\s+it\b/iu.test(text.slice(start, i));
      if (isNext(next, i + join[0].length) || roomWork) return join[0].length;
    }
    const room = spokenRoomJoin.exec(tail);
    if (room && workClause(tail.slice(room[0].length))) return room[1]!.length; // keep "in the <room>" with its new clause
  }
  const separator = char === "," ? "," : /^(?: and | then )/iu.exec(text.slice(i, i + 6))?.[0];
  if (!separator) {
    // RT-FIX-21: "… eighty five pounds each bathroom tile the floor": after a priced clause, a room word then a work verb
    // starts the next item (the room opens for it), never stays on the row before.
    if (recognition?.roomLeads && /\s/u.test(char) && !/\s/u.test(text[i - 1] ?? " ") && recognition.pricedBetween(start, i)) {
      const roomNext = new RegExp(`^${roomPart}(?![\\p{L}])\\s+`, "iu").exec(nextAt(i + 1));
      if (roomNext && spokenVerb.test(nextAt(i + 1).slice(roomNext[0].length))) return 1;
    }
    if (/\s/u.test(char) && !/\s/u.test(text[i - 1] ?? " ") && pricedNextVerb.test(nextAt(i + 1))
      && (recognition ? recognition.pricedBetween(start, i) : amounts(text.slice(start, i)).length > 0)) return 1;
    // RT-FIX-19 round 6: "Make that door fit properly for £200" keeps its object and predicate in one clause.
    // Bounded: only a clause that began with "make that" within the last 80 characters is checked.
    if (/\s/u.test(char) && i - start <= 80 && /^[\s,;.]*make\s+that\b/iu.test(text.slice(start, start + 16))
      && /^make\s+that(?:\s+[\p{L}’'-]+){1,3}$/iu.test(visibleWorkText(text.slice(start, i)).trim())
      // RT-FIX-19 round 7: only while the predicate is still to come ("make that wall good paint the hall": at "paint"
      // the predicate has ended, so the next item starts).
      && /^(?:good|secure|shut|safe|watertight|level|flush|wider|narrower|higher|lower|straight|square|plumb|sound|weatherproof|waterproof|airtight|tight|neat|tidy|clean|open|close|fit|work)\b/iu.test(nextAt(i + 1))
      && ordinaryMakeThat.test(visibleWorkText(text.slice(start, i + 1 + 40)).replace(/^[\s,;.]+/u, ""))) return 0;
    // Continuous speech: "strip out the old kitchen fit six base units" starts a new item at "fit".
    // RT-FIX-21 item 17: "New suite supply and fit for £3,600": a closing "supply and fit" before the price describes the work before it.
    if (/\s/u.test(char) && !/\s/u.test(text[i - 1] ?? " ") && (spokenVerb.test(nextAt(i + 1)) || ordinaryMakeThat.test(nextAt(i + 1)))
      // “boiler repair is £275” names one job. A verb with an object (“repair the tap”) still starts work.
      && !/^repairs?(?:\s*(?:[.,;:!?£]|$)|\s+(?:is|are|was|were|for|at|last|costs?|comes?\s+to)\b)/iu.test(nextAt(i + 1))
      && !/^supply\s+(?:and|&)\s+(?:fit|install)(?:ed)?(?:\s*$|\s+(?:for|at)\b|\s*£)/iu.test(nextAt(i + 1))
      && !tiedBeforeAt(text, start, i) && twoVisibleWords(text, start, i)
      // RT-FIX-21 repair 2 (P1-1): "We won't fit the basin …" stays one clause, so the withdrawal sees its own price.
      && !/(?:\bnot|n['’]t|\bnever|\bwont|\bdont|\bcant)\s*$/iu.test(text.slice(Math.max(start, i - 12), i))) {
      return 1;
    }
    return 0;
  }
  const next = nextAt(i + separator.length);
  // RT-FIX-19 round 9 (pre-review 7310502526): never cut inside a cancellation's list of names ("Cancel the door and the
  // roof then fit a fence"): a clause that starts with a withdrawal keeps "and" / "," with a bare name after it.
  // Round 10 (pre-review 7310926890): only when the clause itself starts with the withdrawal verb ("Clear the scrap …",
  // "don't forget the handle" never count), never across "then", and only while the next name, up to its own boundary,
  // is a bare named target with no amount: "Cancel the door, new boiler £2000" keeps the boiler as its own priced item.
  if (cancelListContinues(text, i, start, separator, next)) return 0;
  // A condition qualifies this clause's price; an explicit next work item still starts a new clause.
  if (startsWithCorrection(next)) return 0;
  // Keep the disposal phrase attached to the removal it describes.
  if (separator.trim().toLowerCase() === "and" && /^take it away\b/iu.test(next)) return 0;
  // RT-FIX-21 repair 4 (SQK-13): "… then in the bedroom er board out the loft" starts the next item at its room.
  if (separator.trim() !== ",") {
    const roomLead = new RegExp(`^(?:in|on)\\s+(?:the\\s+)?${roomPart}(?![\\p{L}])[,\\s]+(?:(?:er|erm|um|uh)[,\\s]+)?`, "iu").exec(next);
    if (roomLead && workClause(next.slice(roomLead[0].length))) return separator.length;
  }
  // "supply and fit one door" is one item.
  if (separator.trim().toLowerCase() === "and" && /(?:^|\s)supply$/iu.test(text.slice(start, i)) && /^(?:fit|install)\b/iu.test(next)) return 0;
  // RT-FIX-21: a recogniser's past tense right after "and" / "then" ("… and tiled the bathroom floor") is the next item.
  // Only after a spoken join: "the hall painted for £300" stays one item.
  // RT-FIX-21: ", and three new sockets at £85 each" after a priced clause is the next item.
  // RT-FIX-21 repair 2 (P1-6): ", and fifty pence" continues the price, never a new item. (P1-10) The priced check uses
  // the one-pass amount index, never a re-read of the growing prefix.
  if (separator === "," && new RegExp(`^and\\s+(?:\\d+|${numberWord}|an?)\\s+\\p{L}`, "iu").test(next)
    && !new RegExp(`^and\\s+(?:\\d+|${numberWord}(?:[\\s-]+${numberWord})?)\\s+(?:pence|p|pee|quid|pounds?)\\b`, "iu").test(next)
    && (recognition ? recognition.pricedBetween(start, i) : amounts(text.slice(start, i)).length > 0)) return separator.length;
  if (isNext(next, i + separator.length) || separator.trim() !== "," && pastWork.test(next)) {
    return separator.length;
  }
  return 0;
}
const pricedJoinWord = String.raw`(?:and\s+also|also|as\s+well\s+as|plus|and(?:[\s,]+(?:um|er|erm|uh))?,?)`;
const pricedJoin = new RegExp(String.raw`^(?:,\s*(?:${pricedJoinWord}\s+)?|\s+${pricedJoinWord}\s+)`, "iu");
const notAnItem = /^(?:the\s+)?(?:vat|materials?|parts|labou?r|extras?|delivery|disposal|fees?|costs?|expenses|tax|a\s+half|half|fifty\s+pence|\d+\s*p\b)\b/iu;
const ellipticalItem = new RegExp(`^(?:a|an|\\d+|${numberWord}(?:[\\s-]+${numberWord})?)\\s+(?!(?:day|days|week|weeks|hour|hours|month|months|metre|metres|meter|meters|square|linear|piece|pair|visit|room)\\b)(?:new\\s+|old\\s+)?[\\p{L}'’-]+(?:\\s+[\\p{L}'’-]+){0,2}\\s+(?:for|at)\\s+(?:£|\\d|(?:a|${numberWord})\\s+(?:hundred|thousand|grand)\\b|${numberWord}(?:[\\s-]+${numberWord})*\\s+(?:pounds|quid)\\b)`, "iu");
const pastWork = /^(?:removed|fitted|tiled|painted|plastered|skimmed|laid|built|replaced|repaired|rewired|installed|hung|stripped|ripped|sanded|primed|decorated|rendered|boarded|sealed|supplied)\s+(?:the|a|an|new|old|six|two|three|four|\p{L}+)\b/iu;

/** The draft's next-item predicate, shared with numeric checks. */
export function plainNextItem(next: string, isWork: (value: string, alreadyVisible?: boolean) => boolean,
  isTiming: (value: string, alreadyVisible?: boolean) => boolean, clauseTotal: boolean): boolean {
  return isWork(next, true) || isTiming(next, true) || overallPrice.test(next) || /^(?:about\s+)?(?:£?\d|in total\b|altogether\b|all in\b)/iu.test(next) && clauseTotal;
}

const comparisonCurrency = /£|\b(?:pounds?|quid)\b/iu;
const comparisonWords = (part: string) => part.trim().toLowerCase().replace(/\s+/gu, " ");
const directlyPricedWork = /^(fit|replace|install|repair|paint|tile|hang|lay|seal) ((?:the|a|an) [\p{L}-]+(?: [\p{L}-]+){0,4}) (?:for|at)$/iu;
const comparisonReference = (before: string, after: string) => {
  const bought = purchasedBefore.exec(before);
  if (bought?.index === 0 && (!after || after === "themselves")) return { work: bought[1]!, purchased: true };
  const named = reportedPriceBefore.exec(before)?.index === 0 ? /^to (.+?)(?: on a different job)?$/iu.exec(after) : null;
  return named ? { work: named[1]!, purchased: false } : null;
};

/** A separately priced instruction can identify the exact work repeated in a detached comparison.
 * Keep the original comparison in a review note. An ambiguous run-on, different work, correction, or qualifier
 * outside these simple forms stays with the ordinary reader. Neither side supplies a price to the other. */
function detachedComparisons(text: string, amountPunctuation: Set<number>): Map<number, { end: number; words: string }> {
  const detached = new Map<number, { end: number; words: string }>();
  if (!/\b(?:quoted|charged|billed|bought)\b/iu.test(text)) return detached;

  const current = new Set<string>(), purchasedItems = new Set<string>();
  const candidates: { start: number; end: number; words: string; work: string; purchased: boolean }[] = [];
  let start = 0;
  for (const stop of text.matchAll(/[.!?;\r\n]|$/gu)) {
    if (amountPunctuation.has(stop.index)) continue;
    const from = start, end = stop.index + stop[0].length;
    start = end;
    const words = text.slice(from, stop.index);
    if (stop[0] === "?" || words.length > 360 || !comparisonCurrency.test(words) || invisibleFormat.test(words)) continue;
    const prices = amounts(words);
    if (!prices.length || prices.length > 2 || prices.some(price => price.pence === null)) continue;
    const first = prices[0]!, firstEnd = first.index + first.text.length;
    const before = comparisonWords(words.slice(0, first.index)), tail = words.slice(firstEnd);
    const own = directlyPricedWork.exec(before);
    if (prices.length === 2) {
      // A complete current instruction ends at its first price. A new explicit speaker/subject
      // starts the comparison and repeats the exact work. The normal clause split confirms a reference-first restart.
      const second = prices[1]!;
      if (!own || !/^\s/u.test(tail)) continue;
      const ref = comparisonReference(comparisonWords(words.slice(firstEnd, second.index)), comparisonWords(words.slice(second.index + second.text.length)));
      if (ref && ref.work === (ref.purchased ? own[2] : `${own[1]} ${own[2]}`)) {
        const at = from + firstEnd;
        detached.set(at, { end, words: text.slice(at, end).trim() });
      }
      continue;
    }
    const after = comparisonWords(tail);
    if (own && !after) {
      current.add(`${own[1]} ${own[2]}`);
      purchasedItems.add(own[2]!);
      continue;
    }
    const ref = comparisonReference(before, after);
    if (ref) candidates.push({ start: from, end, words: text.slice(from, end).trim(), ...ref });
  }
  for (const ref of candidates) if ((ref.purchased ? purchasedItems : current).has(ref.work))
    detached.set(ref.start, { end: ref.end, words: ref.words });
  return detached;
}

// Unknown final object nouns are fine. Words in front of them must be tangible work qualifiers;
// a relative clause or a price qualifier cannot silently turn a reference figure into a fixed charge.
const offerModifiers = new Set(("new old existing replacement basic damaged broken loose stiff cracked scuffed rotten leaking internal external " +
  "inside outside front back upper lower upstairs downstairs hot cold main spare rear side small large " +
  "kitchen bathroom bedroom hall hallway loft garden garage cellar porch utility timber wooden metal " +
  "steel copper brass plastic glass slate ceramic wall floor ceiling sink door window gate cupboard " +
  "cabinet fence radiator shower curtain light boiler basin flat-pack bedside toilet roll extractor towel paving silicone " +
  "upvc shed stair dining dining-room mortar carpet switch power wobbly heavy end hose").split(" "));
function directOfferObject(words: string) {
  const object = /^(?:(?:the|that|this|your)\s+)?(?:a\s+pair\s+of|one|two|three|four|five|six|seven|eight|nine|ten)\s+(.+)$/iu.exec(words)
    ?? /^(?:the\s+owner['’]s\s+own|the|a|an|that|this|your)\s+(.+)$/iu.exec(words);
  if (!object) return false;
  const nouns = object[1]!.toLowerCase().split(/\s+/u);
  const head = nouns.pop()!;
  if (!/^[\p{L}-]+$/u.test(head) || nouns.length > 6) return false;
  // The final two words in “the damaged skirting boards” name one object.
  if (/^boards?$/u.test(head) && nouns.at(-1) === "skirting") nouns.pop();
  // “that cracked bit of grout” or “the damaged section of pipe”.
  if (nouns.at(-1) === "of" && /^(?:bit|patch|piece|section|length)$/u.test(nouns.at(-2) ?? "")) nouns.splice(-2);
  return !/^(?:it|them|one|ones|also|already|instead|later|not|there|together|separately|individually|estimates?|allowances?|budgets?|quotes?|bids?|deposits?|payments?|costs?|prices?|rates?|balances?|labou?r|vat)$/u.test(head)
    && nouns.every(word => offerModifiers.has(word));
}

const confirmationLead = /^\s*(?:just\s+)?to confirm[,\s]+/iu;
// “To confirm” introduces an agreed fitted price only when the complete statement names a concrete installation item.
// The numeric verifier sees that opener too, so it must recognise the same scope as the initial reader.
function confirmedFittedItem(before: string, after: string) {
  const lead = confirmationLead.exec(before);
  if (!lead || !/^\s+fitted$/iu.test(after) || !/\s+is\s+$/iu.test(before)) return null;
  const scope = before.slice(lead[0].length).replace(/\s+is\s+$/iu, "");
  if (!directOfferObject(scope) || !/\b(?:socket|switch|radiator|tap|sink|basin|bath|boiler|door|lock|gate|fan|unit|shelf|window|screen|light|latch|hinge|valve|pump|panel)$/iu.test(scope)) return null;
  return { scope, start: lead[0].length };
}

const offerAction = /^(?:put up|put together|put|make good|sort(?: out)?|re-?seal|re-?fit|re-?fix|touch up|pressure wash|plane|clear|check|test|adjust|ease|change|patch|fit|install|replace|repair|fix|paint|clean|hang|lay|tile|sand|seal|plaster|remove)\s+/iu;
const offeredGerund = /^(?:fitting|replacing|repairing|fixing|installing|painting|cleaning(?: out)?|sealing|clearing|tiling|retiling|hanging|patching|trimming|levelling)\s+/iu;
const offerLocation = /\s+(?:in|on|under|around|round|by)\s+|\s+there$/iu;

function offerScope(scope: string, contextual: boolean, gerund = false) {
  const work = scope.replace(/^supply\s+and\s+(?=(?:fit|install)\s)/iu, "");
  const action = gerund ? offeredGerund : offerAction;
  const objectLead = /^give\s+(.+?)\s+a\s+bleed(?=\s+and\s+|$)/iu.exec(work);
  const sharedObject = contextual && /^(?:clear|clean|remove|replace)\s+and\s+(?:check|test|repair|re-?fit)\s+it$/iu.test(work);
  if (sharedObject) return true;
  if ((!action.test(work) && !objectLead) || !/^[\p{L}\s’'-]+$/u.test(work)) return null;
  // An explicit companion action can share the first item's object.
  const parts = work.split(/\s+and\s+/iu);
  if (parts.length > 3) return null;
  const valid = parts.every((part, index) => {
    if (index > 0 && /^(?:check|test|sand|seal|pin|glue|concrete|hang|fit|re-?fit|re-?hang)\s+it(?:\s+(?:smooth|in|back on|then))?$/iu.test(part)) return true;
    if (contextual && index === 0 && /^(?:replace|fit|refix|refit|repair|clear)\s+(?:it|a new one)$/iu.test(part)) return true;
    const head = index === 0 && objectLead ? objectLead[1]! : part.replace(index === 0 ? action : offerAction, "");
    const object = head.replace(/\s+so\s+it\s+(?:closes|shuts|opens|fits|runs|works)\s+properly$/iu, "")
      .replace(/\s+with\s+a\s+(?:basic|new|replacement)\s+one\s+supplied$/iu, "");
    if (directOfferObject(object)) return true;
    const placeOnly = gerund && index === 0 ? /^(?:round|around|behind|under)\s+/iu.exec(object) : null;
    if (placeOnly) return directOfferObject(object.slice(placeOnly[0].length));
    const location = offerLocation.exec(object);
    if (!location || !directOfferObject(object.slice(0, location.index))) return false;
    const place = object.slice(location.index + location[0].length);
    return !place || /^there$/iu.test(place) || directOfferObject(place);
  });
  // Preserve separately named rooms for the ordinary room reader.
  const rooms = new Set(Array.from(scope.matchAll(new RegExp(`\\b${roomPart}\\b`, "giu")), found => found[0].toLowerCase()));
  return rooms.size > 1 ? null : valid;
}

const offerTail = /^(?:[,\s]+(?:all\s+in|altogether|both\s+together|together))$/iu;
const offerInclusions = /^(?:[,\s]+(?:(?:and\s+that\s+includes?|including)\s+([\p{L}’' -]+?)(?:\s+included)?|(?:with\s+)?([\p{L}’' -]+?)\s+included|(?:just\s+the\s+fitting|labou?r\s+only|supplied\s+and\s+fitted|fitted)))$/iu;

function statedOfferInclusions(tail: string) {
  const inclusions = offerInclusions.exec(tail);
  if (!inclusions) return false;
  const list = inclusions[1] ?? inclusions[2];
  return !list || list.split(/\s+and\s+/iu).every(part => {
    const item = part.replace(/^(?:the|your|our)\s+/iu, "");
    return /^(?:fittings?|fixings?|materials?|labou?r|parts?|call-out|clearing\s+it|concrete|glass|glue|grout|mortar|paint|sealant|adhesive|plugs?|screws?|supplied\s+parts?)$/iu.test(item)
      || directOfferObject(`the ${item}`);
  });
}

// Only a physical target introduced by “for …,” or a short diagnosed fault can supply
// the noun for “replace it” or “fit a new one”. The cited scope then includes that target.
const offerTarget = /^(?:for\s+([^,;.!?]+),|([^,;.!?]+?)(?:['’]s|\s+has)\s+(?:blocked|come\s+loose|come\s+off\s+its\s+runner)\s*;)\s*/iu;
const offerPerson = /^(?:i|we)(?:['’]ll|\s+(?:can|could|will))\s+/iu;
const offerActionIntro = /^(?:(?:the|our)\s+(?:fixed\s+)?price\s+to|to|for)\s+/iu;
const offerCharge = /^(?:i|we)(?:['’]d|\s+would)\s+charge\s+/iu;

function priceBeforeOfferScope(text: string, start: number): { work: Cell; notes: string[] } | null {
  const value = text.slice(start);
  const lead = offerCharge.exec(value);
  if (!lead) return null;
  const prices = amounts(value);
  if (prices.length !== 1 || prices[0]!.pence === null) return null;
  const price = prices[0]!, end = price.index + price.text.length;
  const before = value.slice(0, price.index), after = value.slice(end);
  const link = /^\s+to\s+/iu.exec(after);
  if (lead[0].length !== price.index || !link || saidAmountOpen(before, after)
    || invisibleFormat.test(text) || allPricesGross.test(text) || paymentWords.test(value)) return null;
  const scopeStart = end + link[0].length;
  const inclusionAt = value.indexOf(",", scopeStart);
  const scopeEnd = inclusionAt < 0 ? value.length : inclusionAt;
  if (!offerScope(value.slice(scopeStart, scopeEnd), false)) return null;
  const inclusions = value.slice(scopeEnd);
  if (inclusions && !statedOfferInclusions(inclusions)) return null;
  return { work: { value: value.slice(0, scopeEnd), start, pricedScopeStart: scopeStart, pricedScopeEnd: scopeEnd },
    notes: inclusions ? [`Confirm inclusions: “${inclusions.slice(1).trim()}”.`] : [] };
}

// “Put a hundred and fifteen on sealing round the bath.” The quote marker
// licenses currency-free number words only here; the same words elsewhere stay open.
export function dictatedOfferMoney(words: string): number | null {
  const found = amounts(words);
  if (found.length) return found.length === 1 && found[0]!.text === words ? found[0]!.pence : null;
  if (!/^(?:a\s+)?[\p{L}]+(?:[ -]+[\p{L}]+){0,12}$/iu.test(words)) return null;
  const value = spokenPounds(/^hundred\b/iu.test(words) ? `a ${words}` : words);
  return value !== null && value >= 20 && value < 10_000 ? value * 100 : null;
}

type DictatedOffer = { binding: NamedPriceBinding; notes: string[] };
const dictatedOfferLead = /^(?:just\s+)?put\s+|^(?:i\s+)?told\s+(?:him|her|them)\s+|^i(?:['’]ve|\s+have)\s+said\s+/iu;
const explicitCurrency = /£|\b(?:pounds|quid)$/iu;
const dictatedOfferLink = /\s+(for|on|to)\s+/giu;
const noteFill = /^(?:right[,\s]+)?(?:where (?:have|did) i (?:put|leave) my (?:keys|pen|pencil|tape)|oh|ah|thanks|cheers)\s*$/iu;
const noteSite = /^(?:the|that|this|it|there)\b[^.!?]*?\b(?:is|are|was|were|has|have|wants?|catches?|comes?|[’']s)\b/iu;
const notePurchase = /^(?:he|she|they|the (?:owner|customer|client))\s+(?:(?:already\s+)?(?:paid|bought|ordered)|(?:was|were)\s+saying)\b/iu;
const noteRestriction = /\b(?:cancel|scratch|scrap|leave\s+off|withdraw|replace\s+instead|changed\s+my\s+mind|not\s+doing|pending|approval|provisional|might|may|alternativ(?:e|ely)|depending|assum(?:e|es|ing)|estimat(?:e|ed)|supplier|quote|price|cost|bill|discount|more|extra|previously|last\s+(?:time|year|month|week|summer|winter)|(?:didn['’]t|doesn['’]t)\s+include|(?:only\s+)?if|unless)\b/iu;
// “The mirror is not included.” changes the scope of the priced work, so it is never a harmless site note.
const noteExclusion = /\b(?:not|n['’]t|no\s+longer|never|exclud(?:e|es|ed|ing)|except|without|instead|extra|scope|separate(?:ly)?|others|someone\s+else|left\s+out|leave\s+(?:it|that|them|this)\s+out|dropp?(?:ed|ing)?|off\s+the\s+(?:list|job|quote))\b/iu;
const noteBarePrice = /\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand)\b/iu;
const noteIndependentWork = /(?:^|[,;]\s*|\band\s+)(?:please\s+)?(?:i['’]ll\s+|we['’]ll\s+|(?:we|i)\s+(?:can|will|need\s+to)\s+)?(?:fit|replace|repair|remove|paint|hang|install|fix|clear|add)\s+/iu;
function dictatedOfferNote(words: string) {
  if (noteFill.test(words)) return true;
  if (noteRestriction.test(words) || noteIndependentWork.test(words) || noteExclusion.test(words)) return false;
  if (notePurchase.test(words)) return true;
  if (mentionedAmounts(words).length || noteBarePrice.test(words) || /[£€$\d]/u.test(words)) return false;
  return noteSite.test(words)
    || /^(?:i\s+)?told\s+(?:him|her|them)\s+i['’]d\s+let\s+it\s+dry\b/iu.test(words)
    || /^(?:do\s+not|don['’]t)\s+move\b/iu.test(words);
}

/** Read a self-contained on-site quote surrounded by unpriced site notes or reported purchases.
 * A second current price, scope change or uncertain surrounding context uses the ordinary draft instead. */
export function dictatedSpokenOffer(text: string): DictatedOffer | null {
  if (text.length > 500 || !/[.!?]\s+\p{L}/u.test(text)
    || !/\b(?:put|told|said|pounds|quid)\b|^\s*£/iu.test(text)
    || invisibleFormat.test(text) || allPricesGross.test(text) || spokenCorrection.test(text)) return null;
  const sentences: { words: string; start: number; end: number; stop: string }[] = [];
  const priceStops = amountPoints(text);
  let start = 0;
  for (const stop of text.matchAll(/[.!?]|$/gu)) {
    if (priceStops.has(stop.index)) continue;
    const raw = text.slice(start, stop.index);
    const words = trimSourceText(raw);
    if (words) sentences.push({ words, start: start + raw.indexOf(words), end: stop.index, stop: stop[0] });
    start = stop.index + stop[0].length;
  }
  let match: DictatedOffer | null = null;
  const context: string[] = [];
  for (const part of sentences) {
    const words = part.words;
    const lead = dictatedOfferLead.exec(words);
    const link = [...words.matchAll(dictatedOfferLink)].find(separator => {
      const figure = words.slice(lead?.[0].length ?? 0, separator.index);
      return !!(lead || part.start === 0 && explicitCurrency.test(figure)) && dictatedOfferMoney(figure) !== null;
    });
    if (!link || part.stop === "?") {
      if (!dictatedOfferNote(words)) return null;
      context.push(words + part.stop);
      continue;
    }
    if (match) return null;
    const priceAt = lead?.[0].length ?? 0;
    const priceWords = words.slice(priceAt, link.index);
    const scopeAt = link.index + link[0].length;
    const scope = words.slice(scopeAt);
    const pence = dictatedOfferMoney(priceWords);
    if (pence === null || !offerScope(scope, false, link[1]!.toLowerCase() !== "to")
      || saidAmountOpen(words.slice(0, priceAt), words.slice(link.index))
      || grossVatBefore.test(words) || paymentWords.test(words)) return null;
    match = { binding: { workStart: part.start + scopeAt, workEnd: part.start + words.length,
      priceStart: part.start + priceAt, priceEnd: part.start + link.index,
      clauseStart: part.start, clauseEnd: part.end, pence }, notes: [] };
  }
  if (match && context.length) match.notes.push(`Check the surrounding site notes: “${context.join(" ").slice(0, 460)}”`);
  return match;
}

export const detachedOfferCondition = /[.;]\s+(?:(?:that|this|it)\s+(?:assumes?|depends\s+on|is\s+subject\s+to)|only\s+if|assuming|provided\s+that|(?:pending|subject\s+to)\s+(?:approval|confirmation))\b/iu;

// “I’ll put up the curtain pole and make good the holes for £85” offers one price for a named scope.
// Keep that scope together so the regular amount, VAT and citation checks see both actions.
function directSpokenOffer(text: string): { work: Cell; notes: string[]; lineCoversTotal?: true } | null {
  if (text.length > 500) return null;
  // A confirmation with no work verb must name a concrete installation item and end at “fitted”.
  // “The allowance is £140” and a supplier’s quote cannot establish either the work or its price.
  if (confirmationLead.test(text)) {
    const clause = text.trimEnd().replace(/\.$/u, "");
    const price = amounts(clause);
    if (price.length !== 1 || price[0]!.pence === null) return null;
    const amount = price[0]!, end = amount.index + amount.text.length;
    const before = clause.slice(0, amount.index), after = clause.slice(end);
    const item = confirmedFittedItem(before, after);
    if (!item || saidAmountOpen(before, after)) return null;
    return { work: { value: clause.slice(item.start, end), start: item.start, pricedScopeEnd: item.scope.length },
      notes: [`Confirm inclusions: you said “${amount.text} fitted” for “${item.scope}”.`] };
  }
  const conversational = /^\s*(?:(?:right|ok(?:ay)?|so|well|now|anyway)[,\s]+)*/iu.exec(text)![0];
  const target = offerTarget.exec(text.slice(conversational.length));
  const targetWords = target?.[1] ?? target?.[2];
  const contextual = !!targetWords && directOfferObject(targetWords);
  const introAt = conversational.length + (contextual ? target![0].length : 0);
  const lead = offerPerson.exec(text.slice(introAt)) ?? (!contextual ? offerActionIntro.exec(text.slice(introAt)) : null);
  if (!lead) return contextual ? null : priceBeforeOfferScope(text.trimEnd().replace(/\.$/u, ""), conversational.length);
  const workAt = introAt + lead[0].length;
  const gerund = /^for\b/iu.test(lead[0]);
  if (gerund && !offeredGerund.test(text.slice(workAt))) return null;
  const priceLink = /^(?:the|our)\b/iu.test(lead[0]) ? /\s+is\s+$/iu
    : gerund || /^to\b/iu.test(lead[0]) ? /,\s*(?:(?:it|that)(?:['’](?:s|d\s+be|ll\s+be)|\s+(?:is|will\s+be|would\s+be))\s+)?$/iu
      : /\s+for\s+$/iu;
  const statement = text.slice(workAt).trimEnd().replace(/\.$/u, "");
  // A separate past-tense comparison with an explicit time marker supplies context, never another
  // charge. Keep the full comparison in a question; do not absorb a new job, correction or qualifier.
  const historyAt = /[.;]\s+(?=(?:we|i)\s+(?:did|fitted|installed|charged|quoted)\b)/iu.exec(statement);
  const notes: string[] = [];
  if (historyAt) {
    const history = statement.slice(historyAt.index + historyAt[0].length);
    const mentions = amounts(history);
    if (mentions.length !== 1) return null;
    const mention = mentions[0]!;
    const before = history.slice(0, mention.index), after = history.slice(mention.index + mention.text.length);
    if (!/^(?:we|i)\s+(?:did|fitted|installed|charged|quoted)\s+(?:[\p{L}’'-]+\s+){1,6}for\s+$/iu.test(before)
      || !/^\s*,?\s*(?:mind\s*,?\s*)?(?:(?:but\s+)?that\s+was\s+)?(?:last\s+(?:week|month|summer|winter|year)|(?:ages|years|months|weeks)\s+ago)\s*$/iu.test(after)) return null;
    notes.push(`Confirm the comparison figure in “${history.slice(0, 380)}”. It is from earlier work.`);
  }
  const detachedCondition = detachedOfferCondition.exec(statement);
  if (detachedCondition && /[.;!?]/u.test(statement.slice(detachedCondition.index + detachedCondition[0].length))) return null;
  const offered = detachedCondition ? statement.slice(0, detachedCondition.index)
    : historyAt ? statement.slice(0, historyAt.index) : statement;
  const prices = amounts(offered);
  if (prices.length !== 1) return null;
  const price = prices[0]!, end = price.index + price.text.length;
  const before = offered.slice(0, price.index), after = offered.slice(end);
  const link = priceLink.exec(before);
  if (price.pence === null || !link || saidAmountOpen(before, after) || paymentWords.test(offered)
    || invisibleFormat.test(text) || grossVatBefore.test(before) || allPricesGross.test(text)) return null;
  const allIn = offerTail.test(after);
  const includes = statedOfferInclusions(after);
  if (after && !allIn && !includes) return null;
  // An inclusion may sit between the work and the price connector (“clear the gutter, including disposal, it’s …”).
  const saidScope = before.slice(0, link.index);
  const inclusionAt = saidScope.indexOf(",");
  const scope = inclusionAt < 0 ? saidScope : saidScope.slice(0, inclusionAt);
  const scopeInclusions = saidScope.slice(scope.length).replace(/,$/u, "");
  if (scopeInclusions && !statedOfferInclusions(scopeInclusions)) return null;
  const named = offerScope(scope, contextual, gerund);
  if (named === null) return null;
  const scopeAt = contextual ? conversational.length + (target?.[1] ? target[0].indexOf(target[1]) : 0) : workAt;
  const value = text.slice(scopeAt, workAt + end);
  const unnamedBundle = /\bboth\s+together\b/iu.test(after)
    && !/\band\b/iu.test(scope.replace(/^supply\s+and\s+(?:fit|install)\b/iu, ""));
  if (detachedCondition || unnamedBundle) {
    const qualified = text.slice(scopeAt).trimEnd();
    notes.push(`Confirm the offer terms: “${qualified.slice(0, 420)}”.`);
    return { work: { value: qualified, start: scopeAt, openPrice: true }, notes, lineCoversTotal: true };
  }
  if (!named) {
    notes.push(`Does “${price.text}” cover all the work in “${scope.slice(0, 325)}”? Confirm the scope and price.`);
    return { work: { value, start: scopeAt, openPrice: true }, notes, ...(allIn ? { lineCoversTotal: true as const } : {}) };
  }
  if (scopeInclusions) notes.push(`Confirm inclusions: “${scope + scopeInclusions}”.`);
  if (includes) notes.push(`Confirm inclusions: “${price.text + after}”.`);
  return { work: { value, start: scopeAt, pricedScopeEnd: workAt - scopeAt + scope.length }, notes, ...(allIn ? { lineCoversTotal: true as const } : {}) };
}

/** A rate followed by a stated extension is one pricing statement. Until both
 * figures can be checked together, keep the source intact and ask; splitting an
 * inclusion such as “labour and paint, making £483” invents a second charge.
 * This deliberately recognises only bounded recap language. Independent work,
 * separately priced materials/labour and explicit room/job totals keep their
 * ordinary reading. No arithmetic or VAT conversion is inferred here. */
function repeatedRateStatement(text: string): Cell | null {
  if (text.length > 500 || /[!?\n]|\b(?:whole job|for the lot|for everything|room total)\b/iu.test(text)) return null;
  const prices = amounts(text);
  if (prices.length !== 2) return null;
  const [rate, extension] = prices;
  const afterRate = text.slice(rate!.index + rate!.text.length);
  const qualifier = rateAfter(afterRate);
  if (!qualifier) return null;
  const between = text.slice(rate!.index + rate!.text.length + qualifier[0].length, extension!.index);
  // “call the tiling line” repeats a label already present before the rate.
  const named = /^[\s,;]*call the ([\p{L}-]+) line\s*$/iu.exec(between);
  const prefix = text.slice(0, rate!.index);
  const repeatsLabel = named && prefix.toLowerCase().split(/[^\p{L}-]+/u).includes(named[1]!.toLowerCase());
  const inclusionSummary = /^[\s,;]*(?:for\s+(?:labou?r|parts|materials?)(?:\s+and\s+(?:paint|fitting|materials?|labou?r))?[,\s]+)?making\s*$/iu.test(between);
  const labourSummary = /^[\s,;]*that (?:fitting )?labou?r totals\s*$/iu.test(between);
  if (!repeatsLabel && !inclusionSummary && !labourSummary) return null;
  // Do not swallow a subsequent job (or a genuine whole/room total) merely
  // because its first price happened to follow an extended rate.
  const tail = text.slice(extension!.index + extension!.text.length);
  if (!/^[\s,.]*(?:(?:(?:labou?r|materials?|parts|fittings?|units?|tiles?|boards?|paint) (?:included|not included|excluded|supplied by (?:you|the customer))|including VAT|plus VAT)[\s,.]*)*$/iu.test(tail)) return null;
  return { value: text.trimEnd().replace(/\.$/u, ""), start: 0, openPrice: true };
}

/** A recogniser may omit the pause between a reported quote and an exact restart of the job.
 * Both clauses must already be present independently and the regular price checks must accept the second. */
function repeatedWorkAfterComparison(text: string, chunks: Cell[]): boolean {
  if (chunks.length !== 2 || text.length > 360 || !/\b(?:quoted|charged|billed)\b/iu.test(text) || invisibleFormat.test(text)) return false;
  const prior = chunks[0]!, current = chunks[1]!;
  if (prior.correction || current.correction || !text.startsWith(prior.value, prior.start) || !text.startsWith(current.value, current.start)
    || /\S/u.test(text.slice(0, prior.start))
    || !/^\s+$/u.test(text.slice(prior.start + prior.value.length, current.start))
    || !/^\s*[.!]?\s*$/u.test(text.slice(current.start + current.value.length))) return false;
  const price = plainPrice(current);
  if (!price || price.at + price.value.length !== current.value.length || !comparisonCurrency.test(price.value)) return false;
  const own = directlyPricedWork.exec(comparisonWords(current.value.slice(0, price.at)));
  if (!own || /\b(?:and|or|if|unless|not|without|except|including|excluding|vat)\b/iu.test(own[2]!)) return false;
  const prices = amounts(prior.value);
  if (prices.length !== 1 || prices[0]!.pence === null) return false;
  const reported = prices[0]!;
  if (!comparisonCurrency.test(reported.text)) return false;
  const ref = comparisonReference(comparisonWords(prior.value.slice(0, reported.index)),
    comparisonWords(prior.value.slice(reported.index + reported.text.length)));
  return !!ref && !ref.purchased && ref.work === `${own[1]} ${own[2]}`;
}

// An explicitly retained job can be scheduled later without withdrawing its
// separately stated, exact line price. Only one amount and one named job qualify.
export function retainedScheduledWork(text: string): { chunk: Cell; note: string } | null {
  if (text.length > 800 || /\n/iu.test(text)) return null;
  const sections = /^([^.!?;]+)[.!?;]\s*([\s\S]+)$/u.exec(text);
  if (!sections) return null;
  const opening = /^(?:(?:we will|please)\s+)?(?:defer|hold|postpone|pause)\s+(?:the\s+)?([\p{L}-]+(?:\s+[\p{L}-]+){1,3}?)\s+(?:until|for)\s+.+$|^the\s+([\p{L}-]+(?:\s+[\p{L}-]+){1,3}?)\s+is to be done later(?:,.*)?$/iu.exec(sections[1]!);
  if (!opening || /\b(?:and|also|plus|as well as|skip hire|cancellation fee|deposit|paid|gross)\b/iu.test(sections[1]!)) return null;
  const object = (opening[1] ?? opening[2])!.toLowerCase().replace(/\s+/gu, " ");
  const prices = mentionedAmounts(text);
  if (prices.length !== 1 || prices[0]!.pence === null) return null;
  const price = prices[0]!;
  // The complete price sentence must corroborate this same retained job. No
  // material, fee, payer, VAT, rate or date qualification may hide in its tail.
  if (!/^\s*\.?\s*$/u.test(text.slice(price.index + price.text.length))) return null;
  const beforePrice = text.slice(text.indexOf(sections[2]!, sections[1]!.length), price.index).trim();
  const confirmation = /^(?:it is deferred,? not cancelled,? at|it is postponed,? not withdrawn,? and costs)\s*$/iu.test(beforePrice);
  const named = /^do not remove (?:the\s+)?([\p{L}-]+(?:\s+[\p{L}-]+){1,3}) from the quote\.\s*it is\s*$/iu.exec(beforePrice);
  if (!confirmation && !(named && named[1]!.toLowerCase().replace(/\s+/gu, " ") === object)) return null;
  const value = sections[1]!;
  return { chunk: { value, start: 0, recap: { workStart: 0, workEnd: value.length,
    priceStart: price.index, priceEnd: price.index + price.text.length, clauseStart: value.length + 1, clauseEnd: text.length, pence: price.pence! } },
    note: `Confirm timing for the retained work: “${text.slice(0, 450)}”.` };
}
// A tightly bounded restatement can change an inclusion or a measured quantity
// without using a short numerical correction cue. Require the complete source
// and repeated subject/rate; the result stays open rather than choosing money.
function corroboratedScopeRevision(text: string): boolean {
  const prices = mentionedAmounts(text).sort((a, b) => a.index - b.index);
  if (prices.length !== 2 || prices.some(price => price.pence === null)) return false;
  const first = prices[0]!, second = prices[1]!;
  const template = `${text.slice(0, first.index)}MONEY${text.slice(first.index + first.text.length, second.index)}MONEY${text.slice(second.index + second.text.length)}`;
  const inclusion = /^the ([\p{L}-]+(?:\s+[\p{L}-]+){0,4}) were MONEY supply only[—,;.\s]+sorry,? that needs fitting too[.\s]+([\p{L}-]+(?:\s+[\p{L}-]+){0,4}) supply and fit are MONEY\.?$/iu.exec(template);
  if (inclusion && inclusion[1]!.toLowerCase().replace(/\s+/gu, " ") === inclusion[2]!.toLowerCase().replace(/\s+/gu, " ")) return true;
  const accepted = /^the first quote for (?:the )?[\p{L}-]+(?:\s+[\p{L}-]+){0,4} was MONEY[.\s]+they revised it to MONEY after removing (?:the )?[\p{L}-]+(?:\s+[\p{L}-]+){0,3},? and that['’]s the version i accepted\.?$/iu.test(template);
  if (accepted) return true;
  if (first.pence !== second.pence) return false;
  return new RegExp(`^the [\\p{L}-]+(?:\\s+[\\p{L}-]+){0,4} is (?:\\d+(?:\\.\\d+)?|${numberWord}) square metres at MONEY per square metre[.\\s]+i rechecked it[:\\s]+(?:\\d+(?:\\.\\d+)?|${numberWord}) square metres,? same MONEY rate\\.?$`, "iu").test(template);
}
// A revision repeated across sentences can outlive the clause containing its cue.
// Keep a bounded, single work scope together rather than accepting a superseded
// amount from a later sentence. Independent work instructions retain their own
// ordinary boundaries; a cancellation is always handled by the target resolver.
export function documentRevision(text: string): Cell | null {
  // A retained noun different from the scheduled noun leaves "it" unresolved.
  // Preserve both named scopes and ask; the detached pronoun cannot own money.
  const pronounPrices = text.length <= 500 ? mentionedAmounts(text) : [];
  if (pronounPrices.length === 1 && pronounPrices[0]!.pence !== null) {
    const price = pronounPrices[0]!;
    const template = `${text.slice(0, price.index)}MONEY${text.slice(price.index + price.text.length)}`;
    const mismatch = /^hold (?:the )?([\p{L}-]+(?:\s+[\p{L}-]+){1,3}) (?:until|for) [^.;!?]+;\s*do not remove (?:the )?([\p{L}-]+(?:\s+[\p{L}-]+){1,3}) from the quote\.\s*it is MONEY\.?$/iu.exec(template);
    if (mismatch && mismatch[1]!.toLowerCase() !== mismatch[2]!.toLowerCase()) return { value: text, start: 0, correction: text };
  }
  if (text.length <= 500 && corroboratedScopeRevision(text)) return { value: text, start: 0, correction: text };
  if (text.length > 1500 || /\n|\b(?:cancel|scratch|scrap|forget|withdraw|leave\b.{0,60}\bout|not\s+doing|do\s+not\s+(?:use|bother))\b/iu.test(text)) return null;
  // Imperative work lists keep the established clause resolver, including
  // ordinary "make that opening wider" work. This document fallback requires
  // a subject-led account of one job rather than a sequence of instructions.
  if (!/^(?:the\b|for\b|i\b|that\b|back\s+to\b|sorry\b|we\s+can\s+install\b)/iu.test(text.trim())) return null;
  const prices = mentionedAmounts(text);
  if (prices.length < 2) return null;
  // A determiner after a coordinated or sentence-initial action introduces
  // another named object regardless of whether its verb is in our work list.
  if (/\band\s+[\p{L}-]+\s+(?:the|an?)\b|[.;]\s*(?!(?:the|it|i|for|current|correct(?:ed)?|sorry)\b)[\p{L}-]+\s+(?:the|an?)\b/iu.test(text)) return null;
  const revision = /\b(?:correct(?:ed|ion)?|current\s+(?:price|total|figure|request)|agreed\s+rate|last\s+year['’]?s\s+figure|read\s+(?:the\s+figure\s+)?wrong|transposed|read\s+it\s+backwards|measured\s+again|drawing\s+says|first\s+(?:figure|number)|interrupted|phone\s+rang|someone\s+called|lost\s+(?:my\s+place|the\s+thread)|no,?\s+it\s+is|sorry,?\s+just\s+one\s+room)\b/iu.test(text);
  const selection = /\b(?:or|either)\b|^for\s+[^,.!?]+,[^.]+?\band\b/iu.test(text) && /\b(?:choos(?:e|ing)|chosen|go\s+(?:with|ahead\s+with)|decided\s+on|not\s+selected)\b/iu.test(text);
  if (!revision && !selection) return null;
  if (selection && !revision) {
    const choice = /\b(?:choos(?:e|ing)|chosen|go\s+(?:with|ahead\s+with)|decided\s+on)\s+(?:the\s+)?([\p{L}-]+)/iu.exec(text);
    const preceding = /\b([\p{L}-]+)\s+is\s+chosen\b/iu.exec(text);
    const selected = choice && !/^(?:at|for|by|with)$/iu.test(choice[1]!) ? choice[1] : preceding?.[1];
    const choiceAt = preceding?.index ?? choice?.index ?? 0;
    if (!selected || !text.slice(0, choiceAt).toLowerCase().includes(selected.toLowerCase())) return null;
  }
  // Separate instructions are independent even when a later sentence corrects
  // one of them. Match noun words, so a repeated instruction for the same work
  // can still be reviewed as one scope. Do not collapse coordinated quantities.
  if (/\band\s+(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+)?(?:a\s+|an\s+|the\s+)?[\p{L}-]+\s+at\s+£/iu.test(text)) return null;
  const actions = [...text.matchAll(/(?:^|[.;]\s*|\band\s+|\bthen\s+)(?:we\s+(?:can|will)\s+|please\s+)?((?:fit|install|paint|tile|replace|repair|skim|lay|build|remove|hang|supply)\b[^£.;—]{0,100})/giu)].filter(action => !/^(?:supply|fit)\s*(?:use\b|$)/iu.test(action[1]!));
  if (actions.length > 1 && !actions.every(action => /^(?:supply|fit)(?:\s*—|\s*$)/iu.test(action[1]!))) {
    const objects = actions.map(action => new Set((action[1]!.toLowerCase().match(/[\p{L}-]+/gu) ?? []).slice(1).filter(word => !/^(?:a|an|the|for|at|to|and|it|is|with|one|two|three|four|five|six|seven|eight|nine|ten)$/u.test(word))));
    if (objects.slice(1).some(words => ![...words].every(word => objects[0]!.has(word)))) return null;
  }
  // A second named noun-led price ("the gate is £410") is independent unless
  // its subject is repeated in the opening subject of this revision.
  const opening = text.slice(0, prices[0]!.index).toLowerCase().replace(/-/gu, " ");
  for (const action of actions) {
    if (action.index <= prices[0]!.index) continue;
    const object = action[1]!.replace(/^(?:fit|install|paint|tile|replace|repair|skim|lay|build|remove|hang|supply)\b/iu, "").trim();
    if (!object) continue; // "supply and fit" has no newly named object.
    const names = (object.toLowerCase().match(/[\p{L}-]+/gu) ?? []).filter(word => !/^(?:a|an|the|for|at|to|and|it|is|with|one|two|three|four|five|six|seven|eight|nine|ten)$/u.test(word));
    if (names.length && !names.every(word => opening.includes(word))) return null;
  }
  const laterSubjects = [...text.slice(prices[0]!.index + prices[0]!.text.length).matchAll(/(?:[.;]\s*|\band\s+)(?:the\s+)([\p{L}-]+(?:\s+[\p{L}-]+){0,3}?)\s+(?:is|costs?|stays)\s+£/giu)];
  if (laterSubjects.some(subject => !opening.includes(subject[1]!.toLowerCase().replace(/^(?:current|correct(?:ed)?)\s+/iu, "").replace(/\s+(?:price|total|rate|figure)$/iu, "").replace(/-/gu, " ")) && !/^(?:current price|current total|correct price|correct total|price|total|rate|figure)$/iu.test(subject[1]!))) return null;
  return { value: text, start: 0, correction: text };
}
/** Deterministic local draft helper, not an accuracy claim. A builder must check
 * every line. Offsets always refer to the untouched source, including prices.
 * ITEM: records never enter this path. No source text is executed or fetched.
 */
// `isWork` lets the context reader (SQ-C) also treat "in the kitchen rip out …" as work; the v1 parser passes the default.
export function plainDraft(text: string, isWork: (value: string, alreadyVisible?: boolean) => boolean = workClause,
  isTiming: (value: string, alreadyVisible?: boolean) => boolean = (value, visible) => timing.test(visible ? value : visibleWorkText(value))): { chunks: Cell[]; corrections: Cell[]; notes: string[]; title: Cell | null; spokenJoins?: boolean; openWalkthrough?: true; hasClarifiedContext?: boolean; directOffer?: true; lineCoversTotal?: true } {
  // #1398 desktop review P2-8: the held amounts (XM-1 rate, XM-6 supplier, XM-4 option), read once and only when needed.
  let held: { priceStart: number; priceEnd: number; pence: number; question: string }[] | undefined;
  const heldTotalQuestion = (chunk: Cell) => {
    held ??= [...rateBasisHolds(text, amounts), ...supplierPriceHolds(text, amounts), ...optionPriceHolds(text, amounts)];
    const end = chunk.start + chunk.value.length, said = amounts(chunk.value).map(amount => amount.pence);
    if (said.length) return held.find(hold => hold.priceStart < end && hold.priceEnd > chunk.start && said.includes(hold.pence))?.question;
    // A bare figure the amount reader leaves out ("Wickes want 800 in total for the kitchen") is read as pounds here only.
    const bare = (value: string) => [...value.matchAll(/(?<![\d£.,])\d{2,6}(?![\d,.%])/gu)].map(match => ({ text: match[0], index: match.index, pence: Number(match[0]) * 100 }));
    return [...rateBasisHolds(chunk.value, bare), ...supplierPriceHolds(chunk.value, bare), ...optionPriceHolds(chunk.value, bare)][0]?.question;
  };
  const scheduled = retainedScheduledWork(text);
  if (scheduled) return { chunks: [scheduled.chunk], corrections: [], title: null, notes: [scheduled.note], spokenJoins: true, directOffer: true, lineCoversTotal: true };
  const revision = documentRevision(text);
  if (revision) return { chunks: [revision], corrections: [revision], title: null, notes: [], spokenJoins: true, lineCoversTotal: true };
  const repeatedRate = repeatedRateStatement(text);
  if (repeatedRate) return { chunks: [repeatedRate], corrections: [], title: null, directOffer: true, lineCoversTotal: true,
    notes: ["Confirm the quantity, rate and stated line total together before quoting; the total is not an additional charge."] };
  const recap = namedPriceRecap(text, amounts);
  if (recap.length) return { chunks: recap.map(binding => ({ start: binding.workStart,
    value: text.slice(binding.workStart, binding.workEnd), recap: binding })), title: null, notes: [], corrections: [], spokenJoins: true };
  const field = fieldPriceRecap(text, amounts);
  if (field) return { ...field, title: null, corrections: [], spokenJoins: true, directOffer: true };
  const summary = repeatedSummaryItems(text, spokenPounds);
  if (summary.length) return { chunks: summary, title: null, notes: [], corrections: [], spokenJoins: true };
  const offer = directSpokenOffer(text);
  if (offer) return { chunks: [offer.work], corrections: [], notes: offer.notes, title: null, directOffer: true, ...(offer.lineCoversTotal ? { lineCoversTotal: true } : {}) };
  const dictated = dictatedSpokenOffer(text);
  if (dictated) {
    const { workStart, workEnd } = dictated.binding;
    return { chunks: [{ value: text.slice(workStart, workEnd), start: workStart, recap: dictated.binding }],
      corrections: [], notes: dictated.notes, title: null, directOffer: true, lineCoversTotal: true };
  }
  const walk = conversationalOpenWork(text, saysPriceNumber);
  if (walk) return { ...walk, title: null, corrections: [], spokenJoins: true, openWalkthrough: true };
  const chunks: Cell[] = [], notes: string[] = [];
  let hasClarifiedContext = false;
  const clarifyComparison = (words: string) => {
    notes.push(`Confirm the comparison figure in “${words}” is background only.`);
    hasClarifiedContext = true;
  };
  const points = amountPoints(text);
  const recognition = plainRecognition(text);
  // Any spoken correction keeps the earlier clause reading (corrections resolve against whole clauses).
  const correctionSaid = new RegExp(spokenCorrection.source, "iu").test(text);
  const comparisons = correctionSaid ? undefined : detachedComparisons(text, points);
  const amountSpans = [...hideRoomNumbers(text).matchAll(amountToken)]
    .map(match => ({ start: match.index, end: match.index + match[0].length }));
  const boundaryAmountStarts = new Map([...hideRoomNumbers(text).matchAll(boundaryPriceLiteral)]
    .map(match => [match.index + match[0].length, match.index]));
  // SQ-ST-06: "rewire the garage four hundred and forty pounds": a said amount is never cut at its own "and" or comma.
  // Only said (word) amounts: a figure like "£200\u200b," keeps its own separator rules.
  const inAmount = new Uint8Array(text.length + 1);
  for (const said of hideRoomNumbers(text).matchAll(spokenAmountAll)) inAmount.fill(1, said.index + 1, said.index + said[0].length);
  let amountIndex = 0;
  let spokenJoins = false;
  let proposedRestartAt = -1;
  const add = (start: number, end: number) => {
    // "paint the walls and then paint the ceiling": the "and" before "then" joins the items, it is not work.
    // U+FEFF is both whitespace and a format character: retain it for the price guard and the source span.
    const raw = text.slice(start, end);
    let value = dropTrailingAnd(trimSourceText(raw));
    if (!value) return;
    let at = start + raw.indexOf(value);
    if (start === proposedRestartAt) {
      // “We can still …” after a withdrawal proposes a separate job. Ask before attaching a charge.
      chunks.push({ value, start: at, openPrice: true });
      notes.push(`Confirm the proposed work and price: “${value.slice(0, 420)}”.`);
      return;
    }
    // RT-FIX-21: punctuated hosted speech. A chatty opener ("Right, so", "and") is not work, a leading "in the kitchen,"
    // opens that room for what follows, and "we're" before the work is not part of its description.
    // RT-FIX-21 repair 1 (P1-3): "We're not fitting the basin for £150" is a withdrawal before any price is read.
    // RT-FIX-21 repair 3 (SQK-07, FZ-2, SQK-02/FZ-3, SQK-03): work said as not being done, a payment or deposit, and a
    // said total are never work lines; their amounts are asked about.
    // RT-FIX-21 repair 5 (#1132 P1-1): the same check after a leading room ("In the kitchen, we won't …", "Kitchen: we
    // won't …", "In the bathroom, the customer is fitting the basin themselves …").
    const roomOff = value.replace(new RegExp(`^(?:(?:in|on)\\s+(?:the\\s+)?)?${roomPart}(?![\\p{L}])\\s*[:,]?\\s+`, "iu"), "");
    if (amounts(value).length && (excludesWork(value) || roomOff !== value && excludesWork(roomOff))) {
      chunks.push({ value, start: at, correction: value });
      return;
    }
    if (!recognition.unpunctuated) {
      const opener = /^(?:(?:right|ok(?:ay)?|so|well|now|and|then)\b[,\s]+)+/iu.exec(value);
      if (opener && value.length > opener[0].length) { value = value.slice(opener[0].length); at += opener[0].length; }
      // RT-FIX-21: "So we've got the kitchen first." names the room the next work is in; it is never the job title.
      const got = new RegExp(`^(?:we['’]ve\\s+got|we\\s+have(?:\\s+got)?|starting\\s+(?:with|in)|start\\s+(?:with|in)|(?:we\\s+need\\s+to\\s+)?do\\s+in)\\s+(?=(?:the\\s+)?${roomPart}(?:\\s+first)?[\\s,]*$)`, "iu").exec(value);
      if (got) {
        chunks.push({ value: value.slice(got[0].length).replace(/(?:\s+first)?[\s,]*$/iu, ""), start: at + got[0].length });
        spokenJoins = true;
        return;
      }
      // Only chatty speech moves the room out: after an opener, or before "we're …". Plain "In the kitchen fit …" is unchanged.
      const lead = new RegExp(`^(?:in|on)\\s+(?:the\\s+)?${roomPart}(?![\\p{L}])[,\\s]+`, "iu").exec(value);
      if (lead && /\p{L}/u.test(value.slice(lead[0].length))
        && (!!opener || /^(?:we're|we are|we'll|we will|i'm|i am|i'll|i will|we need to|we have to)\s/iu.test(value.slice(lead[0].length)))) {
        chunks.push({ value: value.slice(0, lead[0].length).replace(/[,\s]+$/u, ""), start: at });
        spokenJoins = true; // the room heading is never the job title
        value = value.slice(lead[0].length); at += lead[0].length;
      }
      // RT-FIX-21 repair 4: "In the kitchen, we're not fitting the basin for £150": negation is checked again after the room.
      if (amounts(value).length && excludesWork(value)) { chunks.push({ value, start: at, correction: value }); return; }
      // Never before "not" ("We are not doing the basin" is a withdrawal, kept whole).
      const subject = /^(?:we're|we are|we'll|we will|i'm|i am|i'll|i will|we need to|we have to)\s+(?!not\b|n't\b)(?=\p{L})/iu.exec(value);
      if (subject) { value = value.slice(subject[0].length); at += subject[0].length; }
    }
    // RT-FIX-21: a bare room word before a work verb ("kitchen fit a new worktop …") opens that room too.
    const bare = recognition.roomLeads && !workRoomPrefix.test(value) ? new RegExp(`^${roomPart}(?![\\p{L}])\\s+`, "iu").exec(value) : null;
    // RT-FIX-21 item 1: a punctuated sentence led by a bare room word and a priced work verb ("Kitchen fit six doors for
    // £300.") opens that room for its own row; the row never keeps the room word.
    const punctuatedRoom = !recognition.unpunctuated && !correctionSaid && amounts(value).length ? new RegExp(`^${roomPart}(?![\\p{L}])\\s+`, "iu").exec(value) : null;
    const room = recognition.unpunctuated ? workRoomPrefix.exec(value) ?? (bare && spokenVerb.test(value.slice(bare[0].length)) ? bare : null)
      : punctuatedRoom && spokenVerb.test(value.slice(punctuatedRoom[0].length)) ? punctuatedRoom : null;
    if (room && workClause(value.slice(room[0].length))) {
      const heading = room[0].trimEnd();
      chunks.push({ value: heading, start: at });
      chunks.push({ value: value.slice(room[0].length), start: at + room[0].length });
      if (recognition.unpunctuated) spokenJoins = true;
      return;
    }
    if (leadingOfferApproval.test(value) && amounts(value).length) {
      chunks.push({ value, start: at, openPrice: true });
      notes.push(`Confirm the offer terms: “${value.slice(0, 420)}”.`);
      hasClarifiedContext = true;
      return;
    }
    const tail = wholeJobTail.exec(value);
    if (tail && tail.index > 0 && isWork(value.slice(0, tail.index))) {
      const head = value.slice(0, tail.index).trimEnd();
      chunks.push({ value: head, start: at }, { value: tail[0], start: at + tail.index });
    } else {
      const qualifier = detachedOfferCondition.exec(text.slice(end, end + 100));
      chunks.push({ value, start: at, ...(qualifier?.index === 0 && amounts(value).length ? { openPrice: true as const } : {}) });
    }
  };
  const isNext = (next: string, from: number) => plainNextItem(next, isWork, isTiming, recognition.totalAt(from));
  const party = suggestCapturePartyClause(text);
  const correctionEnds = new Map([...text.matchAll(new RegExp(spokenCorrection.source, "giu"))]
    .map(match => [match.index, match.index + match[0].length]));
  let start = 0, correctionInChunkEnd = -1, correctionNeedsAmount = false;
  for (let i = 0; i < text.length; i++) {
    const comparison = comparisons?.get(i);
    if (comparison) {
      add(start, i);
      clarifyComparison(comparison.words);
      start = comparison.end;
      i = start - 1;
      continue;
    }
    if (party && i === party.start) { i = party.end - 1; continue; }
    // A correction marker stays with its source span, including internal commas.
    const correctionEnd = correctionEnds.get(i);
    if (correctionEnd !== undefined) {
      correctionInChunkEnd = correctionEnd;
      const marker = text.slice(i, correctionEnd);
      // Spoken joins can resume work once the marker itself has supplied the
      // replacement. Punctuated clauses retain their existing pause grammar.
      correctionNeedsAmount = !(withdrawal.test(marker) && (!/^scratch$/iu.test(marker)
        || /^\s+(?:that\s+)?(?:then|next|also|and(?:\s+then)?)\b|^\s+that\s*[,;.!?]/iu.test(text.slice(correctionEnd))))
        && !(recognition.unpunctuated && amounts(marker).length);
      i = correctionEnd - 1; continue;
    }
    const char = text[i]!;
    // Withdrawals are complete without a replacement number; the next work item can start after them.
    while (amountIndex < amountSpans.length && amountSpans[amountIndex]!.start < correctionInChunkEnd) amountIndex++;
    const awaitingCorrection = correctionNeedsAmount && correctionInChunkEnd >= start
      && !(amountSpans[amountIndex] && amountSpans[amountIndex]!.start < i)
      && !((boundaryAmountStarts.get(i) ?? -1) >= correctionInChunkEnd);
    // A decimal point or thousands separator belongs to the amount.
    if ((/[.!?;\r\n]/u.test(char) || char === "—" && startsWithCorrection(recognition.next(i + 1))) && !points.has(i)) {
      // This raw prefix test permits unbounded whitespace; use the full suffix, never a window.
      if (char === "." && /\bapprox$/iu.test(text.slice(start, i)) && /^\s*£?\d/u.test(text.slice(i + 1))) continue;
      // RT-FIX-21 repair 3 (SQK-05): "V.A.T." is one word.
      if (char === "." && /(?:^|[^\p{L}])v(?:\.a(?:\.t)?)?$/iu.test(text.slice(Math.max(start, i - 4), i)) && /^(?:a\.t|t|a\.t\.)?/iu.test(text.slice(i + 1, i + 5)) && /\bv\.a\.t\b/iu.test(text.slice(Math.max(0, i - 4), i + 5))) continue;
      // RT-FIX-21 repair 1 (P1-4): "inc. VAT" / "excl. VAT" is one phrase, never a sentence break.
      if (char === "." && /\b(?:inc|incl|ex|excl)$/iu.test(text.slice(Math.max(start, i - 6), i)) && /^\s{0,3}vat\b/iu.test(text.slice(i + 1, i + 8))) continue;
      // Pauses inside a correction stay with it; following work or a room heading starts a new clause.
      const next = recognition.next(i + 1);
      // roomOnly is a whole-clause predicate: read through the actual next terminator.
      if (correctionInChunkEnd >= start && !isWork(next, true) && !roomOnly.test(next.split(/[.!?;\r\n]/u, 1)[0]!)) {
        const lead = /^\s*(?:we|i)\s+can\s+(?:still\s+)?/iu.exec(text.slice(i + 1));
        if (!lead) continue;
        const verbAt = i + 1 + lead[0].length, work = recognition.next(verbAt);
        if (startsWithCorrection(work) || (!isWork(work, true) && !/^re-?seal\s+\p{L}/iu.test(work))) continue;
        add(start, i);
        start = verbAt;
        proposedRestartAt = start;
        i = start - 1;
        continue;
      }
      add(start, i); start = i + 1;
    } else {
      // RT-FIX-21 repair 3 (SQK-01): the comma inside "£1,500 all in" belongs to the amount.
      const separator = points.has(i) || inAmount[i] || char === "," && /\d/u.test(text[i - 1] ?? "") && /^\d{3}(?!\d)/u.test(text.slice(i + 1, i + 5)) ? 0 : plainItemBoundary(text, i, start, isNext, recognition);
      if (!awaitingCorrection && separator) {
        if (recognition.unpunctuated && /^\s+(?:and\s+then|then|next|also)\s+/iu.test(text.slice(i))) spokenJoins = true;
        add(start, i); start = i + separator; i = start - 1;
      }
    }
  }
  add(start, text.length);
  if (!correctionSaid && repeatedWorkAfterComparison(text, chunks)) {
    clarifyComparison(chunks.shift()!.value);
  }
  // "repair" inside an explicitly named current price is a subject noun, not
  // a second instruction. Rejoin only the complete, contiguous price phrase.
  for (let index = 0; index + 1 < chunks.length; index++) {
    const head = chunks[index]!, tail = chunks[index + 1]!;
    if (!/^use the current\b/iu.test(head.value) || !/^\s+$/u.test(text.slice(head.start + head.value.length, tail.start))) continue;
    const value = text.slice(head.start, tail.start + tail.value.length);
    const prices = amounts(value);
    if (prices.length !== 1 || prices[0]!.pence === null) continue;
    const price = prices[0]!;
    const template = `${value.slice(0, price.index)}MONEY${value.slice(price.index + price.text.length)}`;
    if (/^use the current [\p{L}-]+(?:\s+[\p{L}-]+){0,3} price of MONEY\.?$/iu.test(template)) chunks.splice(index, 2, { value, start: head.start });
  }
  // Resolve only the target of a correction, never its numbers. Keep source offsets untouched.
  const corrected: Cell[] = [];
  let namedPriceTargets: Cell[] = [];
  const words = (value: string) => value.toLowerCase().match(/\p{L}+/gu) ?? [];
  const ignored = new Set("the a an for at to price figure amount item first that this it is was should be actually change revise replace forget cancel leave out do not bother with we are doing scratch quote use wrong".split(" "));
  const subjectWords = (value: string) => words(value).filter(word => !ignored.has(word) && !workClause(word));
  const description = (value: string) => {
    const at = amounts(value)[0]?.index ?? value.length;
    return value.slice(0, at).toLowerCase().replace(/^yeah[,\s]+/u, "").replace(/\s+(?:for|at)\s*$/u, "").trim();
  };
  // RT-FIX-19 round 8 (pre-review on e00b52020): a cancellation can name several items ("cancel the door and the wall"):
  // its targets are the names split on "and", ",", "plus" and "as well as".
  const nameGroups = (afterCue: string) => afterCue.split(new RegExp(`[;.!?]|£?\\d|\\b(?:${numberWord}|hundred|thousand|then|next|also)\\b`, "iu"), 1)[0]!
    .split(/\s*,\s*|\s+(?:and|plus|as\s+well\s+as)\s+/iu)
    .map(part => subjectWords(part).filter(word => !(word in numberWords) && !/^(?:hundred|thousand|million|pounds?|quid|pence|grand|and|details?|include|includes|including)$/u.test(word)))
    .filter(group => group.length);
  const carries = (item: Cell, group: readonly string[]) => { const names = subjectWords(description(item.value.slice(0, spokenCorrection.exec(item.value)?.index))); return group.every(word => names.includes(word)); };
  // A named withdrawal after a complete priced item in the same run ("paint wall £300 cancel that door") is its own
  // correction chunk, so it resolves against the item it names, never the work it was spoken after.
  const separated: Cell[] = [];
  // Pence said in earlier chunks, kept as the loop advances (one read per chunk, never a rescan).
  const earlierPence = new Set<number>();
  for (const [index, chunk] of chunks.entries()) {
    if (index > 0) for (const amount of mentionedAmounts(chunks[index - 1]!.value)) if (amount.pence !== null) earlierPence.add(amount.pence);
    const cue = spokenCorrection.exec(chunk.value), head = cue ? chunk.value.slice(0, cue.index) : "";
    const said = cue ? chunk.value.slice(cue.index + cue[0].length) : "";
    // The name is the withdrawal's own first clause, up to any punctuation, digit or number word.
    const named = cue ? subjectWords(said.split(new RegExp(`[,;.!?]|\\d|\\b(?:${numberWord}|hundred|thousand|then|next|also)\\b`, "iu"), 1)[0]!).filter(word => !(word in numberWords)
      && !/^(?:hundred|thousand|million|pounds?|quid|pence|grand|and|details?|include|includes|including)$/u.test(word)) : [];
    // Only a withdrawal naming other work moves out ("… wall £300 cancel that door"); one naming this work stays with it.
    // RT-FIX-21 repair 3 (SQK-06): "… cancel the first one" names the first line, never this one.
    const firstNamed = !!cue && withdrawal.test(cue[0]) && /^\s*(?:the\s+)?first(?:\s+(?:one|item|price|line))?\b/iu.test(said) && index > 0;
    if (firstNamed && isWork(head) && amounts(head).length && !mentionedAmounts(said).length) {
      separated.push({ ...chunk, value: head.replace(/[\s,;]+$/u, "") }, { ...chunk, value: chunk.value.slice(cue!.index), start: chunk.start + cue!.index });
      continue;
    }
    // RT-FIX-19 round 6: "… cancel the door at £100" repeating the door's own price still names other work.
    // RT-FIX-19 round 8 (desktop review 7309772300 P1): the name alone decides; a new amount said with the cancellation
    // ("cancel the door at £150") stays open and asked, and never keeps the cancellation on the work it followed.
    if (cue && withdrawal.test(cue[0]) && isWork(head) && amounts(head).length
      // RT-FIX-19 round 5: the whole name decides ("cancel the front door" after "the back door …" names other work,
      // although both say "door"); the earlier work must carry every named word.
      // RT-FIX-19 round 7: when the name fits this item AND an earlier one ("… back door £120 cancel the door" after
      // "the front door £100"), it moves out too, so the cancellation is resolved against both and asks which one.
      && named.length && (chunks.slice(0, index).some(earlier => named.every(word => subjectWords(description(earlier.value)).includes(word)))
        // Several named targets: each fits this item or an earlier one, and at least one is earlier work.
        // Several named targets, any of them earlier work (coordinator fail-safe: when in doubt, ask, never keep).
        || (() => { const groups = nameGroups(said); return groups.length > 1
          && groups.some(group => chunks.slice(0, index).some(item => carries(item, group))); })())) {
      // RT-FIX-19 round 8: new work said after the cancellation's own clause ("… scratch that … then Fit door 200 pounds")
      // is its own item, never swallowed by the correction.
      const tail = chunk.value.slice(cue.index), joins = /(?:[,;.]\s*|\s+(?:and\s+then|then|next|also|and)\s+)/gu;
      let cut = -1;
      let seen = 0;
      for (const join of tail.matchAll(joins)) { if (++seen > 40) break; const rest = tail.slice(join.index + join[0].length); if (join.index > cue[0].length && isWork(rest) && spokenVerb.test(rest)) { cut = join.index; break; } }
      separated.push({ ...chunk, value: head.replace(/[\s,;]+$/u, "") }, { ...chunk, value: cut < 0 ? tail : tail.slice(0, cut), start: chunk.start + cue.index });
      if (cut >= 0) { const rest = tail.slice(cut).replace(/^(?:[,;.]\s*|\s+(?:and\s+then|then|next|also|and)\s+)/u, ""); separated.push({ ...chunk, value: rest, start: chunk.start + cue.index + tail.length - rest.length }); }
    } else separated.push(chunk);
  }
  for (const chunk of separated) {
    if (/^(?:yeah|yes|okay|ok)[,\s]*$/iu.test(chunk.value)) continue;
    const cue = spokenCorrection.exec(chunk.value);
    // An explicitly named current price supersedes its earlier named work,
    // including noun-led jobs whose action is outside the work verb vocabulary.
    const prices = amounts(chunk.value);
    if (prices.length === 2 && prices[0]!.pence !== null && prices[0]!.pence === prices[1]!.pence) {
      const first = prices[0]!, last = prices[1]!;
      const template = `${chunk.value.slice(0, first.index)}MONEY${chunk.value.slice(first.index + first.text.length, last.index)}MONEY${chunk.value.slice(last.index + last.text.length)}`;
      const repeated = /^no,? (?:the )?([\p{L}-]+(?:\s+[\p{L}-]+){0,3}) is MONEY\.\s*current price(?: is)? MONEY\.?$/iu.exec(template);
      const names = repeated ? subjectWords(repeated[1]!) : [];
      const targets = names.length ? corrected.filter(item => amounts(item.value).length && !paymentWords.test(item.value)
        && names.every(word => subjectWords(description(item.value)).includes(word))) : [];
      if (targets.length) {
        for (const target of targets) target.correction = [target.correction, chunk.value].filter(Boolean).join("; ");
        namedPriceTargets = targets;
        spokenJoins = true;
        continue;
      }
    }
    if (prices.length === 1 && prices[0]!.pence !== null) {
      const price = prices[0]!;
      const template = `${chunk.value.slice(0, price.index)}MONEY${chunk.value.slice(price.index + price.text.length)}`;
      const named = /^current price(?: is)? MONEY for (?:the )?([\p{L}-]+(?:\s+[\p{L}-]+){0,3})\.?$/iu.exec(template)
        ?? /^no,? (?:the )?([\p{L}-]+(?:\s+[\p{L}-]+){0,3}) is MONEY\.?$/iu.exec(template)
        ?? /^the corrected quote for (?:the )?([\p{L}-]+(?:\s+[\p{L}-]+){0,3}) reads MONEY\.?$/iu.exec(template)
        ?? /^use the current ([\p{L}-]+(?:\s+[\p{L}-]+){0,3}) price of MONEY\.?$/iu.exec(template);
      const anonymous = /^current price(?: is)? MONEY\.?$/iu.test(template);
      if (named || anonymous) {
        const names = named ? subjectWords(named[1]!) : [];
        const targets = named ? corrected.filter(item => amounts(item.value).length && !paymentWords.test(item.value)
          && names.length && names.every(word => subjectWords(description(item.value)).includes(word))) : namedPriceTargets;
        if (targets.length) {
          for (const target of targets) target.correction = [target.correction, chunk.value].filter(Boolean).join("; ");
          namedPriceTargets = targets;
          spokenJoins = true;
          continue;
        }
        chunk.correction = chunk.value;
        corrected.push(chunk);
        continue;
      }
    }
    // Noun-led quoted work can still be the explicit target of a count change.
    // Match the corrected noun before a following reaffirmation ("the gate stays
    // £410"), so that independent work keeps its own quantity and price.
    const correctedCount = cue && new RegExp(`\\bmake\\s+that\\s+(?:\\d+|${numberWord})\\s+([\\p{L}-]+)\\b`, "iu").exec(chunk.value);
    if (correctedCount && !isWork(chunk.value.slice(0, cue!.index))) {
      const named = subjectWords(correctedCount[1]!);
      const targets = named.length ? corrected.filter(item => amounts(item.value).length
        && named.every(word => subjectWords(description(item.value)).includes(word))) : [];
      if (targets.length) {
        for (const target of targets) target.correction = [target.correction, chunk.value].filter(Boolean).join("; ");
        const head = chunk.value.slice(0, cue!.index).replace(/[\s,;]+$/u, "");
        if (amounts(head).length && !named.every(word => subjectWords(description(head)).includes(word))) {
          corrected.push({ value: head, start: chunk.start });
        }
        continue;
      }
    }
    if (cue && !isWork(chunk.value.slice(0, cue.index)) && corrected.length) {
      const originalCandidate = (item: Cell) => isWork(item.value) || total.test(item.value) || overallPrice.test(visibleWorkText(item.value));
      const candidates = corrected.filter(item => originalCandidate(item) || captureWorkClause(item.value));
      // Include the named noun inside cues such as "revise the fence price" and "leave the lounge out".
      const allNamed = subjectWords(chunk.value);
      const explicit = /\bfirst\s+(?:price|item|figure|one)\b/iu.test(chunk.value);
      const backReference = /\b(?:first|revise|figure was wrong)\b/iu.test(chunk.value);
      const resolve = (choices: Cell[]) => {
        const matches = choices.filter(item => subjectWords(description(item.value)).some(word => allNamed.includes(word)));
        return explicit ? choices.slice(0, 1) : matches.length ? matches : backReference ? choices : choices.slice(-1);
      };
      // A newly recognised room clause can add a possible correction target,
      // never free a price that the existing correction boundary kept open.
      // RT-FIX-19 round 5: the target is the words after the withdrawal verb ("scrap the door" names the door, never "scrap").
      const withdrawalSubject = description(withdrawal.test(cue[0]) ? chunk.value.slice(cue.index + cue[0].length) : chunk.value).split(new RegExp(`[,;.!?]|£?\\d|\\b(?:${numberWord}|hundred|thousand|then|next|also)\\b`, "iu"), 1)[0]!;
      const withdrawalNames = subjectWords(withdrawalSubject).filter(word => !(word in numberWords)
        && !/^(?:hundred|thousand|pounds?|quid|pence|and)$/u.test(word));
      const namedWithdrawalTargets = withdrawal.test(cue[0])
        ? candidates.filter(item => subjectWords(description(item.value.slice(0, spokenCorrection.exec(item.value)?.index)))
          .some(word => withdrawalNames.includes(word))) : [];
      const completeWithdrawalTargets = namedWithdrawalTargets.filter(item => {
        const names = subjectWords(description(item.value.slice(0, spokenCorrection.exec(item.value)?.index)));
        return withdrawalNames.every(word => names.includes(word));
      });
      // Several named targets, each fitting exactly one line: every one of them is cancelled (left open and asked).
      const groups = withdrawal.test(cue[0]) ? nameGroups(chunk.value.slice(cue.index + cue[0].length)) : [];
      const groupTargets = groups.length > 1 ? groups.map(group => candidates.filter(item => carries(item, group))) : [];
      // Any target found: every matched line, and (when a name matches nothing) the line the cancellation followed, is left
      // open with the correction question, which quotes the unmatched name too. Nothing named is kept priced.
      if (groupTargets.some(found => found.length)) {
        const followed = groupTargets.some(found => !found.length) ? corrected.filter(originalCandidate).slice(-1) : [];
        for (const target of new Set([...groupTargets.flat(), ...followed])) target.correction = [target.correction, chunk.value].filter(Boolean).join("; ");
        continue;
      }
      if (namedWithdrawalTargets.length && completeWithdrawalTargets.length !== 1) {
        // Partial or tied names cannot cancel work or fall back to the last item.
        const prompt = `Confirm cancellation: “${chunk.value.slice(0, 120)}”. Which line did you mean`;
        const names = namedWithdrawalTargets.map(item => `“${description(item.value).slice(0, 160)}”`);
        const question = `${prompt}: ${names.join(" or ")}?`;
        notes.push(...(question.length <= 500 ? [question] : names.map(name => `${prompt}: ${name}?`)));
        continue;
      }
      const targets = completeWithdrawalTargets.length ? completeWithdrawalTargets : [...new Set([...resolve(candidates), ...resolve(candidates.filter(originalCandidate)),
        ...(!namedCorrection.test(chunk.value) && !backReference && !explicit
          && (mentionedAmounts(chunk.value).length || /^\s+that\b/iu.test(chunk.value.slice(cue.index + cue[0].length))) ? candidates.slice(-1) : [])])];
      if (targets.length) {
        for (const target of targets) target.correction = [target.correction, chunk.value].filter(Boolean).join("; ");
        continue;
      }
    }
    const previous = corrected.at(-1);
    // A withdrawal repeating the preceding work, or referring to it as “it”, also puts that price in doubt.
    const withdrawn = previous ? withdrawnAction(chunk.value) : null;
    if (previous && withdrawn) {
      const excluded = description(withdrawn), earlier = description(previous.value);
      const verb = earlier.split(/\s/u, 1)[0];
      if (earlier && (excluded === earlier || excluded.startsWith(earlier + " ")
        || verb && excluded.startsWith(verb + " ") && /\b(?:it|that|those|them)\b/iu.test(excluded))) {
        previous.openPrice = true;
        chunk.correction = chunk.value;
      }
    }
    // A bare noun phrase immediately repeating the object of a work instruction is a speech echo.
    // Require the whole unqualified object. A new action, room, count or price is separate evidence.
    if (previous && !previous.correction && !chunk.correction && !isWork(chunk.value) && !workClause(chunk.value) && /^[\p{L}-]+(?:\s+[\p{L}-]+){0,7}$/u.test(chunk.value)) {
      const previousObject = /^(?:chang(?:e|ing)|replac(?:e|ing)|fit(?:ting)?|install(?:ing)?|paint(?:ing)?|repair(?:ing)?)\s+(?:the\s+)?(.+)$/iu.exec(previous.value)?.[1];
      if (previousObject && previousObject.toLowerCase() === chunk.value.replace(/^the\s+/iu, "").toLowerCase()) continue;
    }
    if (previous && isWork(chunk.value) && !amounts(previous.value).length && !previous.correction
      && description(chunk.value).startsWith(`${description(previous.value)} `)) {
      // An unfinished prefix ("fit the, fit the latch") is not an extra item.
      corrected.pop();
      chunk.value = text.slice(previous.start, chunk.start + chunk.value.length);
      chunk.start = previous.start;
    }
    const repeat = previous && amounts(chunk.value).length && amounts(previous.value).length && isWork(previous.value) && isWork(chunk.value)
      && description(previous.value) === description(chunk.value) ? previous : null;
    if (repeat) {
      repeat.correction = [repeat.correction, chunk.value].filter(Boolean).join("; ");
      continue;
    }
    if (cue) chunk.correction = chunk.value;
    corrected.push(chunk);
  }
  chunks.splice(0, chunks.length, ...corrected);
  const first = chunks[0];
  const titleText = first?.value.split(/ for | at /iu)[0]?.slice(0, 200);
  const titleValue = titleText === undefined ? undefined : trimSourceText(titleText);
  const title = first && titleValue && !leadingOfferApproval.test(first.value) ? { value: titleValue, start: first.start + first.value.indexOf(titleValue) } : null;
  const work = chunks.filter((chunk, index) => {
    if (chunk.openPrice && leadingOfferApproval.test(chunk.value)) return true;
    // An isolated alphanumeric code has no action or unit. Keep its exact words for review.
    // A code attached to a work instruction (e.g. “fit unit 3B2”) stays in its description.
    if (chunks.length > 1 && !chunk.correction && /^\d+[a-z]\d+$/iu.test(chunk.value)) {
      hasClarifiedContext = true;
      notes.push(`What does “${chunk.value.slice(0, 400)}” refer to?`);
      return false;
    }
    if (isTiming(chunk.value)) { notes.push(`Confirm timing: ${chunk.value.slice(0, 450)}`); return false; }
    // RT-FIX-21 repair 3 (SQK-02/FZ-3, SQK-03): money already paid, a deposit or up-front sum, and a said total are asked
    // about, never added as another line.
    if (!amounts(chunk.value).length && allPricesGross.test(chunk.value) && !isWork(chunk.value)) {
      notes.push(`You said “${chunk.value.slice(0, 400)}”. Every price said includes VAT, so none is kept as a net price; confirm the prices before VAT.`);
      return false;
    }
    if (!chunk.correction && amounts(chunk.value).length && !isWork(chunk.value) && !captureWorkClause(chunk.value)
      && (paymentWords.test(chunk.value) || saidTotal.test(visibleWorkText(chunk.value))
        || saidTotalLead.test(visibleWorkText(chunk.value)) && amounts(chunk.value).length === 1 && saidTotalOnly(visibleWorkText(chunk.value)))) {
      // Removing a standalone payment leaves independently priced work eligible for normal reading,
      // just as removing a detached comparison does. The payment itself remains an open question.
      if (paymentWords.test(chunk.value)) hasClarifiedContext = true;
      notes.push(paymentWords.test(chunk.value)
        ? `You said “${chunk.value.slice(0, 400)}”. Is this money already paid, a deposit or up-front? It is not counted as a work price; confirm before quoting.`
        : `You said “${chunk.value.slice(0, 400)}”. That is a total, so it is not added as a line; check it against the rows.`);
      return false;
    }
    // #1309 pre-review P1-1: it opens like a total but also names work ("Total rewire £4,500", "Kitchen is £4,000 for
    // the units"): kept as a row with its price open and asked, never dropped and never kept as a figure.
    if (!chunk.correction && amounts(chunk.value).length === 1 && !paymentWords.test(chunk.value)
      && saidTotalLead.test(visibleWorkText(chunk.value)) && !saidTotalOnly(visibleWorkText(chunk.value))) {
      notes.push(`You said “${chunk.value.slice(0, 400)}”. Is ${amounts(chunk.value)[0]!.text.trim()} a total, or the price for this work? Confirm before quoting.`);
      chunk.openPrice = true;
    }
    if (!isWork(chunk.value) && (total.test(chunk.value) || overallPrice.test(visibleWorkText(chunk.value)))) {
      if (amounts(chunk.value).some(amount => reportedPrice(chunk.value.slice(0, amount.index), chunk.value.slice(amount.index + amount.text.length)))) {
        hasClarifiedContext = true;
        notes.push(`Confirm the comparison figure in “${chunk.value.slice(0, 380)}”. Which price applies to this job?`);
        return false;
      }
      if (chunk.correction) notes.push(correctionQuestion(chunk.correction));
      if (vatWords.test(chunk.value)) notes.push(`Confirm VAT: you said “${chunk.value.slice(0, 400)}”. VAT is not added or taken off.`);
      // #1398 desktop review P2-8: a supplier's, unsettled or unchosen total asks its own question, never "add a price to each line".
      notes.push(heldTotalQuestion(chunk) ?? `You said “${chunk.value.slice(0, 400)}”. Add a price to each line, or put it on one line.`); return false;
    }
    // A bare room-prefixed opening used to be a title. Retain it as work only
    // across a clear following work boundary. A correction/continuation after
    // its amount cannot establish that boundary or authorize a new fixed price.
    const bareRoomOpening = index === 0 && !isWork(chunk.value) && captureWorkClause(chunk.value)
      && !workRoomPrefix.test(chunk.value);
    const unfinishedPrice = bareRoomOpening && amounts(chunk.value).some(amount => {
      const tail = chunk.value.slice(amount.index + amount.text.length).trim();
      return tail && !roomOnly.test(tail);
    });
    const followingMakeWork = ordinaryMakeThat.test(chunks[index + 1]?.value ?? "");
    if (bareRoomOpening && !chunk.correction && followingMakeWork && !unfinishedPrice) {
      // Match from the first visible character (a pasted zero-width prefix keeps its source offset), never assume a match.
      const lead = leadingContentOffset(chunk.value), prefix = roomWorkPrefix.exec(chunk.value.slice(lead));
      if (prefix) { chunk.value = chunk.value.slice(lead + prefix[0].length); chunk.start += lead + prefix[0].length; }
    }
    if (bareRoomOpening && !chunk.correction && (unfinishedPrice || !spokenVerb.test(chunks[index + 1]?.value ?? "") && !followingMakeWork)) {
      notes.push(`Check the opening work and any spoken correction: “${chunk.value.slice(0, 340)}”. Confirm the item, room, quantity and price before quoting.`);
      // RT-FIX-21 repair 3 (SQK-04, FZ-1) and #1127 review 7307404489: the opening stays a source-backed line with its
      // price open, never dropped from the draft.
      chunk.openPrice = true;
      return true;
    }
    return !/^JOB:/u.test(visibleWorkText(chunk.value)) && !(index === 0 && !isWork(chunk.value) && !captureWorkClause(chunk.value) && !amounts(chunk.value).length && (!recognition.unpunctuated || namedClause(chunk.value)) && !(recognition.unpunctuated && roomOnly.test(chunk.value)) && !chunk.correction);
  });
  if (work.length > 100) throw new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED");
  const cleaned = work.map(chunk => {
    if (!party || party.start < chunk.start || party.end > chunk.start + chunk.value.length) return chunk;
    const before = text.slice(chunk.start, party.start).trimEnd();
    const after = text.slice(party.end, chunk.start + chunk.value.length);
    return { ...chunk, value: before + after, start: chunk.start, inferred: !!after.trim(), originalValue: chunk.value };
  });
  // When an objectless “and make good” finishes the preceding physical work, a sole trailing
  // price belongs to that combined description. Separate prices and separately named finishes stay separate.
  let combinedFinish = false;
  for (let index = 1; index < cleaned.length; index++) {
    const work = cleaned[index - 1]!, finish = cleaned[index]!;
    if (!/^make good\b/iu.test(finish.value) || !isWork(work.value) || work.correction || finish.correction
      || work.inferred || finish.inferred || amounts(work.value).length
      || !/^\s+and\s+$/iu.test(text.slice(work.start + work.value.length, finish.start))) continue;
    const amount = plainPrice(finish);
    if (!amount || !/^make good\s*,?\s*(?:for\s+)?$/iu.test(finish.value.slice(0, amount.at))
      || finish.value.slice(amount.at + amount.value.length).trim()) continue;
    cleaned.splice(index - 1, 2, { ...work, value: text.slice(work.start, finish.start + finish.value.length) });
    combinedFinish = true;
  }
  return { chunks: cleaned, ...(combinedFinish ? { directOffer: true as const } : {}), corrections: corrected.filter(chunk => !!chunk.correction), notes, title, ...(spokenJoins ? { spokenJoins: true } : {}), ...(hasClarifiedContext ? { hasClarifiedContext: true } : {}) };
}

function plainPrice(chunk: Cell): (Cell & { pence: number; at: number }) | null {
  const matches = amounts(chunk.value);
  if (chunk.correction || matches.length !== 1 || matches[0]!.text === chunk.value || matches[0]!.pence === null || total.test(chunk.value)) return null;
  const match = matches[0]!;
  // A price-first recap has no preceding description to cite. Keep the full words open for review.
  if (match.index === 0 && /^\s+for\b/iu.test(chunk.value.slice(match.text.length))) return null;
  // Never keep part of an amount: every said-amount guard, the same function totals call.
  const read = hideRoomNumbers(chunk.value);
  if (saidAmountOpen(read.slice(0, match.index), read.slice(match.index + match.text.length), "line")) return null;
  const originals = amounts(chunk.originalValue ?? chunk.value);
  if (originals.length !== 1 || originals[0]!.text !== match.text) return null;
  return { value: match.text, start: chunk.start + originals[0]!.index, pence: match.pence!, at: match.index };
}

export const spokenCount: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, twenty: 20 };
/** "fit six base units": the stated count and what it counts. Only right after the item's verb. */
/** RT-FIX-21 repair 5 (#1132 P1-6): a price with words run on after it, in words or figures ("poundsfit", "£300fit"). */
export const gluedPrice = /\b(?:pounds|quid|pence)\p{L}|£\s?\d[\d,.]*(?!(?:k|m|p|ish)(?![\p{L}]))\p{L}{2}/iu;
/** RT-FIX-21 repair 5 (#1132 P1-5): count words other than a number ("sockets x3", "a pair of", "both", "a dozen"). */
// #1132 pre-review 7309821189 P1-7: the multiplication sign and "times" are counts too ("×3", "3 times").
// SQ-ST-09: words that say a price is for the whole lot ("for the lot", "all in", "the pair", "for both", "in total").
// Desktop review #1311 round 3: a lot word is bound to the price: said right after the amount ("£75 for the three
// sets", "£30 for the both of them"), or followed only by the price or its words ("for the pair, £300"), never as
// part of the work ("between the pair of windows", "for both bedrooms for £120"). Desktop round 4: "between them"
// is dropped, as it is placement as often as price ("three shelves between them"), so the price stays open.
export const lotSaid = new RegExp(`\\b(?:(?<=(?:£\\s?[\\d,.]+|\\d|\\b(?:pounds?|quid|grand|hundred|thousand|fifty|twenty|thirty|forty|sixty|seventy|eighty|ninety|ten|five))[\\s,]{1,4})for\\s+(?:(?:all\\s+)?that|this|the\\s+(?:job|work)|(?:the\\s+)?(?:lot|pair|both|whole\\s+lot|two|three|four|five|six|seven|eight|nine|ten|twelve|\\d+))(?:\\s+of\\s+(?:them|those|these))?|(?:for\\s+)?the\\s+(?:lot|pair|both|whole\\s+lot)(?=\\s*(?:$|[^\\p{L}\\s]|(?:for|at|is|are|was|that['’]?s|comes|costs?|it['’]?s|and|so|then|pounds?|quid|please|altogether|all\\s+in|in\\s+total|${numberWord}|a\\s+hundred)(?![\\p{L}])))|all[\\s-]+in|(?<=(?:^|[,;:.!?]|£\\s?[\\d,.]+|\\d|\\b(?:pounds?|quid|grand|that['’]?s|so|it['’]?s|for|is|comes\\s+to|costs?))\\s{0,3})(?:altogether|all\\s+together)|in\\s+total|(?:the|a)\\s+total(?:\\s+of)?(?=\\s*(?:[£\\d,.]|$|${numberWord}|a\\s+hundred))|(?:that['’]?s|so|comes\\s+to)\\s+(?:a\\s+)?total|for\\s+(?:both|all|the\\s+(?:two|three|four|five|six|seven|eight|nine|ten|twelve|\\d+))(?:\\s+of\\s+(?:them|those))?(?=\\s*(?:$|[^\\p{L}\\s]|(?:for|at|is|are|was|that['’]?s|comes|costs?|it['’]?s|and|so|then|pounds?|quid|please|altogether|all\\s+in|in\\s+total|${numberWord}|a\\s+hundred)(?![\\p{L}])))|all\\s+(?:of\\s+them|(?:two|three|four|five|six|seven|eight|nine|ten|twelve|\\d+)))\\b`, "iu");
/** Desktop review #1311 (Codex) P1-2: "all three" says the lot only for the counted work itself ("Fit all three doors,
 * £300"), never for another count ("six sockets across all three bedrooms for £60"). Also reads a lot word said right after
 * the line's own words ("three blinds for £120 all in", P2-5) when `after` is given. */
export function lotSaidFor(value: string, after = ""): boolean {
  const tail = /^[\s,]*(?:all[\s-]+in|for\s+the\s+(?:lot|whole\s+lot)|in\s+total|altogether|all\s+together)(?![\p{L}])/iu.test(after);
  if (tail) return true;
  if (!lotSaid.test(value)) return false;
  const lots = [...value.matchAll(new RegExp(lotSaid.source, "giu"))];
  return lots.some(lot => {
    const allN = /^all\s+(\d+|\p{L}+)$/iu.exec(lot[0]);
    if (allN && !/^\d/u.test(allN[1]!) && numberWords[allN[1]!.toLowerCase()] === undefined) return true;
    if (!allN) return true;
    const n = /^\d/u.test(allN[1]!) ? Number(allN[1]) : numberWords[allN[1]!.toLowerCase()];
    // Codex round 3 P1-1: "across all three bedrooms" says where the work is. Any count of the work before it ("three sockets
    // across all three bedrooms") is then not the lot, even the same number; with none ("architrave round all seven doors")
    // the place's "all seven" still says the price is for the lot.
    const placed = /\b(?:across|in|into|inside|between|through(?:out)?|over|on|around|round|of)\s+$/iu.test(value.slice(Math.max(0, lot.index - 16), lot.index))
      && /^\s+(?!(?:for|at|is|are|was|that['’]?s|comes|costs?|it['’]?s|and|so|then|pounds?|quid|please)\b)\p{L}/iu.test(value.slice(lot.index + lot[0].length));
    // Another count before it ("six sockets across all three bedrooms") means "all three" counts something else.
    return ![...value.slice(0, lot.index).matchAll(manyCount)].some(match => {
      const said = /^\d/u.test(match[1]!) ? Number(match[1]) : match[1]!.toLowerCase().split(/[\s-]+/u).reduce((sum, word) => sum + (numberWords[word] ?? 0), 0);
      return said > 1 && (placed || said !== n);
    });
  });
}
/** Desktop review #1311 P2 (round 2) and Codex P2-4: a count said earlier in the same sentence ("Three bedrooms, skim the
 * ceilings for £260"), with no price or job of its own in between, counts for this price too. Shared by both readers. */
export function sharedLeadCount(text: string, chunkStart: number, chunkLead: string): boolean {
  const before = text.slice(Math.max(0, chunkStart - 80), chunkStart);
  // A sentence ends at ". ! ? ; or a new line", never at the point inside "£1,200.50".
  const leadIn = before.slice(Math.max(0, ...[...before.matchAll(/[.!?;\n](?!\d)/gu)].map(end => end.index + 1)));
  // Desktop review #1311 P2: a job of its own ("then paint the hall for £100") never takes an earlier job's count.
  const lead = chunkLead.replace(/^[\s,]*(?:(?:and|then|also|next)\s+)+/iu, "");
  const ownWork = workClause(lead, true) && (lead.replace(/^(?:supply\s+and\s+fit|supply\s+only|fit\s+only|re-?\p{L}+|\p{L}+)(?:\s+(?:and|&)\s+\p{L}+)?/iu, "")
    .match(/\p{L}{3,}/gu) ?? []).some(word => !/^(?:for|the|and|only|each|supply|fit|fitted|supplied|pounds?|quid|cost|costs|price|that['’]?s|its|is|are|was|about|included|including|inc|incl)$/iu.test(word))
    // …and the count was said with a job of its own ("Fit two doors, then paint the hall"), not a room ("Three bedrooms, skim the ceilings").
    && workClause(leadIn.replace(/^[\s,.;!?]*(?:(?:and|then|also|next|so|right)[\s,]+)*/iu, ""), true);
  // A bare figure of three digits or more ("for 450 then fix the guttering", "all in 1100 Office") is a price said
  // without a pound sign, never a count for the next job.
  return !ownWork && leadIn.trim() !== "" && !amounts(leadIn).length && !mentionedAmounts(leadIn).length && !new RegExp(`\\d{3,}(?!\\s*(?:${sizeOrMaterial}|mm|mil|cm|m|met(?:re|er)s?)(?![\\p{L}]))`, "iu").test(leadIn) && saysMany(leadIn);
}
// SQ-ST-09 base merge: a size ("762 wide", "24 kilowatt", "2 minute timer"), materials ("4 rolls", "2 tubes of
// silicone") or the sides of one thing ("both gables") say what the work needs, not how many jobs a price is for.
const sizeOrMaterial = String.raw`wide|high|deep|long|thick|tall|kilowatts?|kilo|minutes?|mins?|seconds?|rolls?|tubes?|sheets?|packs?|boxes|cartridges?|sides|ends|gables|series`;
// SQ-ST-09: a count above one said for the work ("four window boards", "there's four of them", "two niches"). A label
// ("Item two", "Bedroom 3", "Point two"), a size ("3 bed", "2 coats", "4 metres", "2 days") or an amount is not a count.
const manyCount = new RegExp(`(?<![\\p{L}\\d.,£/:×-])(?<!(?:\\b[x×]|\\bby)\\s{1,4})(?<!(?:hundred|hunner|thousand|grand|point)(?:\\s{1,4}and)?[\\s-]{1,4})(\\d{1,4}|${numberWord}(?:[\\s-]+${numberWord})?)\\s+(?!(?:${numberWord}|hundred|hunner|hun|thousand|thou|grand|pounds?|layers?|passes|tins?|off|percent|%|gang|panel(?:led)?|core|pin|port|burner|ring|seater|tier|step\\s+ladder|(?:separate|different)(?=\\s+(?:jobs?|quotes?|things|bits|options|ways|visits?|days?|trips|prices|colou?rs|sizes|places|people|times|occasions|properties|addresses|sites|rooms|houses|customers)(?![\\p{L}]))|jobs?|quotes?|things|bits|trips|options|ways|lots|kids|children|dogs?|cats?|people|men|lads|of\\s+us|quid|k|p|pence|storey|story|coats?|days?|hours?|weeks?|months?|years?|nights?|visits?|met(?:re|er)s?|m|m2|mm|cm|sq|square|linear|foot|feet|ft|inch(?:es)?|percent|per|point|am|pm|o['’]?clock|x|by|to|or|and|a|an|in|at|for|quid|times|weeks?|sided|piece|part|way|bar|kw|amp|amps|mil|litres?|kg|tonnes?|bags?\\s+of|${sizeOrMaterial})(?![\\p{L}]))\\p{L}`, "giu");
// "Raised beds, two" / "Dimmer switches, three": the count said after the work.
const manyAfter = new RegExp(`,\\s*(?:there['’]?s\\s+|there\\s+(?:are|is)\\s+|that['’]?s\\s+)?(\\d{1,4}|${numberWord}(?:[\\s-]+${numberWord})?)(?:\\s+of\\s+(?:them|those|these))?\\s*(?:$|,)`, "iu");
// Desktop review #1311 round 2: "two coats", "2 gang socket", "two days" say a size or a time, never how many jobs a price
// is for, the same words `manyCount` leaves out.
const notCountUnit = new RegExp(String.raw`^(?:${sizeOrMaterial}|coats?|layers?|passes|tins?|gang|panel(?:led)?|core|pin|port|burner|ring|seater|tier|storey|story|sided|piece|part|way|bar|kw|amps?|mil|litres?|kg|tonnes?|bags?|days?|hours?|weeks?|months?|years?|nights?|visits?|trips|times|met(?:re|er)s?|m|m2|mm|cm|sq|square|linear|foot|feet|ft|inch(?:es)?)(?![\p{L}])`, "iu");
export function saysMany(description: string): boolean {
  // Desktop review #1311 round 3: "three 2 gang sockets": an item count before a size said in digits is still a count.
  // Desktop review #1311 (Codex) P1-1: the size in words too ("three two-gang sockets").
  const sized = new RegExp(`(?<![\\p{L}\\d£.,])(\\d{1,3}|${numberWord})\\s+(?:\\d{1,2}|${numberWord})[\\s-]*(?:gang|panel(?:led)?|way|core|pin|port|burner|seater|tier|light|drawer|door|bar)(?![\\p{L}])`, "iu").exec(description);
  // "an eight two six door" is one longer number, not a count and a size.
  if (sized && !new RegExp(`(?:^|[^\\p{L}])(?:${numberWord})[\\s-]+$`, "iu").test(description.slice(Math.max(0, sized.index - 12), sized.index))
    && (/^\d/u.test(sized[1]!) ? Number(sized[1]) : numberWords[sized[1]!.toLowerCase()] ?? 0) > 1) return true;
  // Codex round 3 P1-2: "three 600mm radiators", "three 13 amp sockets": an item count before a measured size.
  const measuredSize = new RegExp(`(?<![\\p{L}\\d£.,])(\\d{1,3}|${numberWord})\\s+\\d{1,4}(?:\\.\\d+)?\\s*(?:mm|mil|cm|amps?|a|w|watts?|kw|v|volts?|inch(?:es)?|in|ltr|litres?|l|kg)(?![\\p{L}\\d])[\\s-]*\\p{L}`, "iu").exec(description);
  if (measuredSize && (/^\d/u.test(measuredSize[1]!) ? Number(measuredSize[1]) : numberWords[measuredSize[1]!.toLowerCase()] ?? 0) > 1
    && !new RegExp(`(?:^|[^\\p{L}])(?:${numberWord})[\\s-]+$`, "iu").test(description.slice(Math.max(0, measuredSize.index - 12), measuredSize.index))) return true;
  const countOf = (said: string) => /^\d/u.test(said) ? Number(said) : said.toLowerCase().split(/[\s-]+/u).reduce((total, word) => total + (numberWords[word] ?? 0), 0);
  // Only the last 200 characters: the trailing strip below is linear on any input (pre-review #1311 P1-1).
  const after = manyAfter.exec(description.slice(-200).replace(/(?:[\s,]+(?:at|for|@|that['’]?s|that is|which is|it['’]?s|call it))*[\s,]*$/iu, ""));
  if (after && countOf(after[1]!) > 1 && !/\b(?:item|point|number|no\.?|bedroom|room|flat|unit|plot|phase|stage|option|step|floor|level)\s*,?\s*$/iu.test(description.slice(0, after.index))) return true;
  for (const match of description.matchAll(manyCount)) {
    if (countOf(match[1]!) < 2) continue;
    // "Boiler service for 2025", "IKEA PAX 236 wardrobe", "the CAT six patch lead", "an eight two six door": a year, a model
    // or part of a longer number (a word number only when the note is not all capitals: "FIT TWO SOCKETS" is a count).
    // Codex round 3 P1-5: in a note said all in capitals, "THE 3 SOCKETS" is a count; only a name word before it is a model.
    if (/^(?:19|20)\d\d$/u.test(match[1]!) || (/^\d/u.test(match[1]!) || /\p{Ll}/u.test(description)) && /\b\p{Lu}{2,}\s+$/u.test(description.slice(Math.max(0, match.index - 12), match.index))
        && (/\p{Ll}/u.test(description) || !/\b(?:THE|A|AN|AND|ALL|OF|FOR|WITH|PLUS|NEW|FIT|FITTING|HANG|HANGING|PAINT|REPLACE|INSTALL|SUPPLY|ADD|PUT|MOVE|SWAP|CHANGE|REMOVE|THEN|ALSO|ANOTHER|OTHER|THOSE|THESE|THEM|UP|IN|ON|TO|BOTH|EXTRA|MORE)\s+$/u.test(description.slice(Math.max(0, match.index - 12), match.index)))
      || new RegExp(`(?:^|[^\\p{L}])(?:${numberWord})[\\s-]+$`, "iu").test(description.slice(Math.max(0, match.index - 12), match.index))) continue;
    // SQ-ST-09 base merge (#1316 desktop P2): "the wall between two windows" says where the work is, not how many.
    if (/\b(?:between|beside|behind|above|below|under(?:neath)?|over|around|across|near|next\s+to|either\s+side\s+of)\s+(?:the\s+)?$/iu.test(description.slice(Math.max(0, match.index - 24), match.index))) continue;
    if (/\b(?:item|point|number|no\.?|bedroom|bed|room|flat|unit|plot|house|phase|stage|day|week|option|part|step|line|floor|level|zone|area|door|window|apartment|block|cupboard|bay|socket|circuit|grade|class|type|size|category|zone|phase|section|stage|tier|lot|at)\s+$/iu.test(description.slice(Math.max(0, match.index - 14), match.index))) continue;
    // "a 3 bed semi", "the four bedroom house": a size, not a count ("the four bedroom doors" is a count).
    if (/^\s*(?:bed(?:room(?:ed)?)?(?![\p{L}])(?=\s*[,.]|\s*$)|bed(?:room)?s?(?:ed)?(?=\s+(?:detached|semi|terrace|house|flat|home|bungalow|property|place|maisonette|cottage|new[\s-]build|extension|loft|end)\b))(?:\s+(?:detached|semi(?:-detached)?|terrace[d]?|house|flat|home|bungalow|property|place|maisonette|cottage|new[\s-]build|extension|loft|semi|end)\b|\s*[,.]|\s*$)/iu.test(description.slice(match.index + match[1]!.length, match.index + match[1]!.length + 40))) continue;
    // "12 Orchard Road": a house number is not a count.
    if (/^\s*(?:[\p{L}'’-]+\s+){0,2}(?:road|rd|street|st|lane|ln|avenue|ave|close|drive|dr|way|crescent|court|place|terrace|gardens|grove|hill|row|walk|mews|square|park)\b/iu.test(description.slice(match.index + match[1]!.length, match.index + match[1]!.length + 40))) continue;
    return true;
  }
  return groupCount.test(description.replace(/\d+(?:\.\d+)?\s*(?:[x×]|by)\s*\d+/giu, " ").replace(/\bboth\s+(?:sides|ends|gables)\b/giu, " "));
}
export const groupCount = /(?:^|\s)(?:[x×]\s?\d+|\d+\s?[x×]|\d+\s+times|(?:a\s+)?pairs?\s+of|both|(?:a\s+)?couple\s+of|(?:a\s+|half\s+a\s+)?dozen|several|(?:a\s+)?few)(?![\p{L}\d])/iu;
export function spokenQuantity(description: string): { count: number; said: string; unit: string; unitStart: number } | null {
  const offset = leadingContentOffset(description);
  const visible = description.slice(offset);
  const match = /^(?:[\p{L}-]+(?:\s+and\s+[\p{L}-]+)?)\s+(\d{1,4}|[a-z]+)\s+((?:[\p{L}-]+\s+){0,2}[\p{L}-]+)$/iu.exec(visible);
  if (!match || !spokenVerb.test(visible)) return null;
  const count = /^\d+$/u.test(match[1]!) ? Number(match[1]) : spokenCount[match[1]!.toLowerCase()];
  if (!count || match[2]!.length > 40 || /^(?:the|a|an|of|for|and|in|on|out|up|off|down)\b/iu.test(match[2]!)) return null;
  // "twenty one doors", "one hundred doors": a count of several words is not read, rather than read in part.
  if (new RegExp(`^(?:${numberWord}|hundred|thousand|and)(?![\\p{L}])`, "iu").test(match[2]!)) return null;
  return { count, said: match[1]!, unit: match[2]!, unitStart: description.length - match[2]!.length };
}

/** RT-FIX-21: "12 square metres at" right before a per-metre price is the measured quantity. Read from the last 120
 * characters only, so a long run of spaces can never make the end-anchored match slow. */
function measureBefore(text: string): { count: string; unit: "m²" | "m"; index: number; unitAt: number; unitText: string } | null {
  const from = Math.max(0, text.length - 120), tail = text.slice(from);
  const m = new RegExp(`(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?|${numberWord}(?:[\\s-]+${numberWord})?)\\s+(square\\s+met(?:re|er)s?|sq\\.?\\s*m(?:etres?)?|m2|m²|met(?:re|er)s?|m)\\s+(?:at|for|@)?\\s*$`, "iu").exec(tail);
  if (!m) return null;
  // RT-FIX-21 repair 1 (P1-1): "twenty five square metres" is 25. Any other number word left before it ("a hundred and
  // five", "twenty five point five") is not read, so the measure stays open.
  // RT-FIX-21 repair 2 (P1-2): "1,250 metres" is read whole; any digit, comma or point left before the measure leaves it open.
  if (new RegExp(`(?:\\d|[,.]\\d*$|\\b(?:${numberWord}|and|point|hundred|thousand))[\\s.,-]*$`, "iu").test(tail.slice(0, m.index))) return null;
  // RT-FIX-21 repair 4: "10 to 12 square metres", "1/2 metre", "10-12 m²": a range or fraction leaves the measure open.
  if (new RegExp(`(?:\\d|\\b(?:${numberWord}))\\s*(?:to|or|-|–|—|/)\\s*$|/\\s*$`, "iu").test(tail.slice(0, m.index))) return null;
  const words = m[1]!.toLowerCase().split(/[\s-]+/u);
  const n = /^\d/u.test(m[1]!) ? Number(m[1]!.replace(/,/gu, "")) : words.length === 2 ? (numberWords[words[0]!]! >= 20 && numberWords[words[0]!]! % 10 === 0 && numberWords[words[1]!]! < 10 ? numberWords[words[0]!]! + numberWords[words[1]!]! : 0) : numberWords[words[0]!];
  if (!n || n <= 0) return null;
  return { count: String(n), unit: /square|sq|2|²/iu.test(m[2]!) ? "m²" : "m", index: from + m.index, unitAt: from + m.index + m[0].indexOf(m[2]!, m[1]!.length), unitText: m[2]! };
}
/** "six doors … per door": the rate's word is the counted thing, singular or plural. */
function sameUnit(unit: string, perWord: string): boolean {
  const a = unit.split(/\s+/u).at(-1)!.toLowerCase(), b = perWord.toLowerCase();
  return [a, `${a}s`, `${a}es`].includes(b) || [`${b}s`, `${b}es`].includes(a);
}

const QUESTION_MAX = 500;
function capQuestion(value: string): string {
  if (value.length <= QUESTION_MAX) return value;
  const high = value.charCodeAt(QUESTION_MAX - 2), end = high >= 0xd800 && high <= 0xdbff ? QUESTION_MAX - 2 : QUESTION_MAX - 1;
  return `${value.slice(0, end)}…`;
}
/** Structured synthetic recipe parser, NOT a live model or natural-language
 * accuracy claim. JOB:/ITEM: records are inert data. No code, URL or commercial
 * action in a record is evaluated. Additional grammar is opt-in QTY:/UNIT:/RATE:.
 * Legacy ITEM recipes retain their visibly defaulted one-item quantity/unit.
 */
export function parseCaptureFixture(sourceId: string, text: string, options?: { unsure?: readonly UnsureSpan[] }): JobRecordProposal {
  const proposal = withBareAmounts(text, () => parseCaptureNote(sourceId, text));
  return options?.unsure?.length ? openUnsureProposal(text, proposal, options.unsure) : proposal;
}

function parseCaptureNote(sourceId: string, text: string): JobRecordProposal {
  if (!sourceId || sourceId.length > 128 || !text.trim() || text.length > 50_000) {
    throw new CaptureFixtureError("INVALID_FIXTURE_SOURCE");
  }
  const runOn = unpunctuatedSpeech(text);
  const halls = runOn ? misheardHalls(text) : [];
  text = markRoomMoves(text, runOn);
  let offset = 0;
  const sourceLines = text.split("\n").map(raw => {
    const leading = leadingContentOffset(raw);
    const line = { raw: raw.slice(leading), start: offset + leading }; offset += raw.length + 1; return line;
  });
  const items = sourceLines.filter(line => /^ITEM:/u.test(line.raw));
  if (items.length > 100) throw new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED");
  const titles = sourceLines.filter(line => /^JOB:[ \t]*\S/u.test(line.raw));
  const title = titles[0];
  const titleValue = title ? trimSourceText(title.raw.slice(4)) : undefined;
  if (titleValue && titleValue.length > 200) throw new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED");
  const extracted = (start: number, length: number) => ({
    kind: "extracted" as const,
    span: { sourceId, sourceVersion: 1 as const, start, end: start + length },
  });
  const defaulted = (note: string) => ({ kind: "defaulted" as const, note });
  // #1346 review: every question fits the 500-character cap whatever row words it quotes ("£150 deposit", paid notes,
  // run-together words, VAT notes); a longer one is cut with an ellipsis rather than failing the save.
  const question = (said: string) => ({ question: {
    value: capQuestion(said), provenance: { kind: "inferred" as const, note: "A human must resolve the source ambiguity" },
  } });
  const questions: JobRecordProposal["questions"] = [question(items.length
    ? "Confirm disposal and waste allowance" : "Check this line. Use Split to make separate work items, then edit and accept each one.")];
  if (titles.length > 1) questions.push(question("Confirm which stated job title applies"));
  for (const said of halls) questions.push(question(misheardHallQuestion(said)));
  let lines: JobRecordProposal["lines"];
  let plainTitle: Cell | null = null;
  let roomsTitle: string | null = null;
  if (!items.length) {
    const draft = plainDraft(text);
    for (const chunk of draft.chunks) if (chunk.correction) {
      questions.push(question(correctionQuestion(chunk.correction)));
    }
    // V2-SQ-J: a clause that only names a room ("In the kitchen", "Upstairs bathroom") opens that room for the rows
    // after it (Reader A labels them); it is never a work row itself.
    // The row decision below still counts the room clause, so "Jones flat. In the kitchen. Fit six doors …" keeps its parsed row.
    const said = draft.chunks.length;
    // RT-FIX-21: run-on speech that names rooms but no title is named from those rooms ("Kitchen, bathroom and hallway").
    // Only bare room words lead like headings; "in the kitchen …" is said mid-flow and keeps the default title.
    const roomChunks = draft.chunks.filter(chunk => !chunk.inferred && roomOnly.test(visibleWorkText(chunk.value))).map(chunk => visibleWorkText(chunk.value));
    const named = [...new Set(roomChunks.map(value => value.replace(/^(?:(?:and|then|the)\s+)+/iu, "").replace(/[\s,:-]+$/u, "").toLowerCase()))];
    roomsTitle = plainRecognition(text).roomLeads && named.length && !roomChunks.some(value => /^(?:(?:and|then)\s+)*(?:in|on|upstairs|downstairs)\b/iu.test(value)) ? (named.length === 1 ? named[0]! : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`).replace(/^./u, c => c.toUpperCase()).slice(0, 200) : null;
    draft.chunks = draft.chunks.filter(chunk => !chunk.areaHeading && (chunk.inferred || !roomOnly.test(visibleWorkText(chunk.value))));
    if (draft.chunks.length && workClause(text)) plainTitle = draft.spokenJoins && roomOnly.test(draft.title?.value ?? "") ? null : draft.title;
    // One spoken item with a stated price ("supply and fit one door for three hundred pounds") is a line too; an unclear price stays open.
    // RT-FIX-21 item 11: a room named as its own sentence ("Kitchen. Fit a new worktop for 600 quid.") leads the one item.
    const roomLed = draft.chunks.length === 1 && !!draft.title && roomOnly.test(visibleWorkText(draft.title.value)) && workClause(draft.chunks[0]!.value)
      && (/^[\s,;-]*[.!?:\n][\s.!?:]*$/u.test(text.slice(draft.title.start + draft.title.value.length, draft.chunks[0]!.start))
        // RT-FIX-21 item 17: "In the kitchen, supply and fit new units for 4,000 pounds." opens the room with a comma.
        || /^(?:in|on)\s/iu.test(visibleWorkText(draft.title.value)) && /^\s*,\s*$/u.test(text.slice(draft.title.start + draft.title.value.length, draft.chunks[0]!.start)))
      && !draft.chunks[0]!.correction
      // Nothing else said after the one item ("… Should take two weeks" keeps the single open line).
      && !text.slice(draft.chunks[0]!.start + draft.chunks[0]!.value.length).replace(/[\s.!]/gu, "");
    // RT-FIX-21 repair 1 (P2-8): "We're fitting a new worktop for £600." is one item too; only the subject came before it.
    const subjectOnly = /^\s*(?:(?:right|ok(?:ay)?|so|well)\b[,\s]+)*(?:we['’]re|we are|we['’]ll|we will|i['’]m|i am|i['’]ll|i will|we need to|we have to)\s+$/iu.test(text.slice(0, draft.chunks[0]?.start ?? 0));
    const single = draft.chunks.length === 1 && ((workClause(text) || subjectOnly && workClause(draft.chunks[0]!.value))
      && (leadingContentOffset(text.slice(0, draft.chunks[0]!.start)) === draft.chunks[0]!.start || subjectOnly) || roomLed)
      && (amounts(draft.chunks[0]!.value).length > 0 || !!draft.chunks[0]!.correction);
    // Notes with no recognised work remain one open source-backed line. Keeping
    // an uncertain first clause must not turn ordinary prose into invented scope.
    // RT-FIX-21 repair 5 (#1160 P2): "Kitchen: take out the old units for £400." is work after its room label.
    const roomLabel = new RegExp(`^\\s*${roomPart}\\s*:\\s*`, "iu");
    const recognisedWork = draft.chunks.some(chunk => captureWorkClause(chunk.value) || roomLabel.test(chunk.value) && captureWorkClause(chunk.value.replace(roomLabel, "")));
    const correctedTotal = draft.spokenJoins && draft.corrections.some(chunk => total.test(chunk.value));
    if (draft.openWalkthrough || draft.directOffer || (said >= 2 && draft.chunks.length > 0 && (recognisedWork || draft.spokenJoins)) || single
      || (correctedTotal || draft.hasClarifiedContext) && recognisedWork) {
      plainTitle = draft.spokenJoins && roomOnly.test(draft.title?.value ?? "")
        || roomLed && /^(?:in|on)\s/iu.test(visibleWorkText(draft.title?.value ?? "")) ? null : draft.title;
      questions[0] = question("Confirm disposal and waste allowance");
      questions.push(...draft.notes.map(question));
      lines = draft.chunks.map(chunk => {
        if (chunk.recap) {
          // Codex P1-3: a recapped price ("Put £112 on hanging two mirrors") gets the same each-or-all check.
          const many = saysMany(chunk.value) && !lotSaidFor(chunk.value);
          if (many) questions.push(question(`Check “${chunk.value.slice(0, 300)}”: is ${text.slice(chunk.recap.priceStart, chunk.recap.priceEnd)} each or for all of them? Confirm before quoting.`));
          return {
            description: { value: chunk.value, provenance: extracted(chunk.start, chunk.value.length) },
            quantity: { value: "1", provenance: defaulted("One item per draft line; confirm before quoting") },
            unit: { value: "item", provenance: defaulted("Draft work item; confirm before quoting") },
            unitPricePence: many ? { value: null, provenance: defaulted("Each or for all was not said") }
              : { value: chunk.recap.pence, provenance: extracted(chunk.recap.priceStart, chunk.recap.priceEnd - chunk.recap.priceStart) },
          };
        }
        const found = draft.openWalkthrough ? null : plainPrice(chunk);
        const after = found ? chunk.value.slice(found.at + found.value.length) : "";
        // "fit six doors at fifty pounds each": the price is for one of the counted items.
        // "per door" or "a door" only when it names the counted thing; "per pair" or "a day" leaves the price open.
        // VAT words after the per-item word ("a door plus VAT") do not hide it.
        // Rate qualifier guard: "a/an/per <noun>" right after the amount is a rate whatever follows it.
        const whole = new RegExp(`^\\s+(?:per|an?)\\s+([\\p{L}-]+)${vatTail}?\\.?$`, "iu").exec(after);
        const qualifier = rateAfter(after);
        // RT-FIX-21 repair 4 (P2-8): "at £25 per square metre" names a square-metre rate in two words.
        const squareRate = /^\s+(?:a|per)\s+(square)\s+met(?:re|er)s?\.?$/iu.exec(after);
        const per = whole ?? squareRate ?? (qualifier?.[1] !== undefined ? qualifier : null);
        // Punctuated text only: unpunctuated speech keeps asking (a per-unit price is never read from run-on words).
        // RT-FIX-21 item 10: "20 m² at £25 per linear metre": the rate's unit is not the measure's, so ask about the unit.
        const measureSaid = found ? measureBefore(chunk.value.slice(0, found.at)) : null;
        const rateUnit = /^\s*(?:(?:a|per)\s+)?(?:\/\s*)?(?:square\s|sq\.?\s*m\b|m2\b|m²)/iu.test(after) ? "m²" : /^\s+(?:a|per)\s+linear\s|^\s+(?:a|per)\s+met(?:re|er)\b|^\s+(?:a|per)\s+m(?![²2\p{L}])/iu.test(after) ? "m" : null;
        // RT-FIX-21 repair 2 (P1-4): "20 m² at £25 per metre" names a length rate for an area: open. The colloquial
        // "12 square metres at £60 a metre" stays a square-metre rate.
        // RT-FIX-21 repair 3 (SQK-08): skirting, coving, pipe … are lengths; an area measure for them is unclear: open.
        const lengthWork = /\b(?:skirting|architrave|coving|cornice|dado|picture\s+rail|beading|edging|guttering|gutters?|pipes?|pipework|cables?|fenc(?:e|ing)|kerbs?|trim)\b/iu.test(chunk.value.slice(0, found?.at ?? 0));
        const unitMismatch = !!measureSaid && (measureSaid.unit === "m²" && lengthWork || rateUnit !== null && (measureSaid.unit === "m²" ? /^\s+(?:a|per)\s+linear\s|^\s+per\s+met(?:re|er)\b|^\s+(?:a|per)\s+m(?![²2\p{L}])/iu.test(after) : rateUnit === "m²"));
        if (unitMismatch)
          questions.push(question(`Confirm the unit: you said “${chunk.value.slice(0, 400)}”; the rate is for a different unit from the measure.`));
        const measured = !unitMismatch && found && per?.[1] && !unpunctuatedSpeech(text) && /^(?:square|met(?:re|er)s?|sq|m2|m²|m)$/iu.test(per[1]) ? measureBefore(chunk.value.slice(0, found.at)) : null;
        const perCount = found && per ? spokenQuantity(chunk.value.slice(0, found.at).trimEnd().replace(/\s+(?:for|at)$/iu, "").replace(/[,;:]$/u, "").trimEnd()) : null;
        const each = !!measured || new RegExp(`^\\s+(?:each|apiece|a piece)${vatTail}?\\.?$`, "iu").test(after) || (!!per && !!perCount && !!per[1] && sameUnit(perCount.unit, per[1]));
        // A per-item word anywhere else is not read, so the price stays open rather than becoming a line price.
        // RT-FIX-21 repair 3 (SQK-10): "… and a toilet for two hundred" after the price is more priced work: open.
        const morePriced = found && new RegExp(`\\b(?:for|at)\\s+(?:£|\\d[\\d,.]*\\s*(?:pounds|quid|k\\b|grand)|(?:a|${numberWord})\\s+(?:hundred|thousand|grand)|${numberWord}\\s+(?:pounds|quid))`, "iu").test(after);
        // RT-FIX-21 repair 4: money already paid or a deposit in a work clause ("Fit the front door, £100 deposit",
        // "customer already paid £100") is never that work's price; words run together after a price ("three hundred
        // poundsfit …") hide where the price belongs. Both leave the price open and ask.
        const paidHere = paymentWords.test(chunk.value);
        const glued = gluedPrice.test(chunk.value);
        if (paidHere) questions.push(question(`You said “${chunk.value.slice(0, 400)}”. Is this money already paid, a deposit or up-front? It is not counted as a work price; confirm before quoting.`));
        if (glued) questions.push(question(`Check “${chunk.value.slice(0, 400)}”: words run together after a price, so the price is not read. Confirm each price before quoting.`));
        const rate = !paidHere && !glued && !chunk.openPrice && !morePriced && !unitMismatch && found && (each || (!per && !/\b(?:each|apiece|per)\b/iu.test(chunk.value))) ? found : null;
        if (!rate && !chunk.correction && (amounts(chunk.value).length || draft.spokenJoins)) questions.push(question(`Confirm price: ${chunk.value.slice(0, 450)}`));
        // "a door including hinges": per door, but the words after it are not part of the line, so they are asked about.
        if (rate && each && per && !whole && !squareRate) questions.push(question(`Check “${chunk.value.slice(0, 400)}”: the words after the price were not read into this line.`));
        if (rate && after.trim() && chunk.pricedScopeStart === undefined && !each && !vatWords.test(after)) questions.push(question(`Confirm price: ${chunk.value.slice(0, 440)}; confirm what the stated amount includes.`));
        // RT-FIX-21 P1-2: a price said including VAT is gross; it is never kept as a net rate.
        // RT-FIX-21 repair 2 (P1-5): "Paint the walls including VAT for £300": VAT words before the amount count too.
        const gross = rate ? grossVat.exec(after) ?? (grossVatBefore.test(chunk.value.slice(0, rate.at)) || allPricesGross.test(text) ? { index: 0 } : null) : null;
        if (gross) questions.push(question(grossQuestion(chunk.value.slice(rate!.at, rate!.at + rate!.value.length + gross.index))));
        else if (rate && vatWords.test(after)) questions.push(question(`Confirm VAT: you said “${chunk.value.slice(0, 400)}”. The price is kept as said; VAT is not added or taken off.`));
        const rateValue = rate && !gross ? rate.pence : null;
        // A trailing stated price is separate from the work description, and so is the "for" before it.
        // RT-FIX-21 item 17: no trailing comma or colon is left on a description ("Tile the floor,").
        // RT-FIX-21 item 8: "paint the walls for £500 to a high standard": the description ends before the priced words
        // (still the cited source text), so a rate edit never shows two prices; the words after are asked about.
        // Only a short qualifier comes out ("to a high standard"); words that join more work ("and get the sparky to …")
        // keep the line whole.
        const description = rate && (each || !after || /^\s*[,;:]?\s*(?![^.!?]*\b(?:and|then|also|plus|but)\b)[^.!?]{1,40}[.!?]?$/iu.test(after) && !/[\d%]/u.test(after) && !/^\s*(?:a\s+|per\s+)?(?:day|days|hour|hours|week|weeks|visit|visits|night|month)\s*[.!?]?$/iu.test(after))
          ? chunk.value.slice(0, measured ? measured.index : rate.at).trimEnd().replace(/\s+(?:for|at)$/iu, "").replace(/,?\s*\b(?:that['’]?s|that is|which is|it['’]?s|that['’]ll be|that will be|call it)$/iu, "").replace(/[,;:]$/u, "").trimEnd() : chunk.value;
        const scopeStart = rate && !gross ? chunk.pricedScopeStart ?? 0 : 0;
        const kept = scopeStart ? chunk.value.slice(scopeStart, chunk.pricedScopeEnd) : description.slice(0, chunk.pricedScopeEnd ?? 500);
        if (description.length > 500) questions.push(question(`Confirm the description for ${kept.slice(0, 160)}; it is longer than one description and was shortened`));
        // A spoken count is kept when no price is stated, or when the price is for one. A price for several is a line price.
        // RT-FIX-21: "three new sockets at £85 each": a noun-led count is read only when the price is said per item.
        // RT-FIX-21 repair 2 (P1-3): "twenty one sockets" is never 20 "one sockets": a number word right after the count
        // leaves the count open.
        const nounLedRaw = each && !measured ? new RegExp(`^(\\d{1,4}|${numberWord})\\s+((?:[\\p{L}-]+\\s+){0,2}[\\p{L}-]+)$`, "iu").exec(kept) : null;
        const nounLed = nounLedRaw && !new RegExp(`^(?:${numberWord}|hundred|thousand|and|point)\\b`, "iu").test(nounLedRaw[2]!) ? nounLedRaw : null;
        const counted = chunk.inferred || chunk.correction || measured ? null : spokenQuantity(kept)
          ?? (nounLed && (/^\d/u.test(nounLed[1]!) ? Number(nounLed[1]) : spokenCount[nounLed[1]!.toLowerCase()])
            ? { count: /^\d/u.test(nounLed[1]!) ? Number(nounLed[1]) : spokenCount[nounLed[1]!.toLowerCase()]!, said: nounLed[1]!, unit: nounLed[2]!, unitStart: kept.length - nounLed[2]!.length } : null);
        // A price left open above (held, more priced work, a unit mismatch) has no rate to quote.
        // #1127 review 7308140484: an opening kept with its price open has no rate; the said amount is quoted instead.
        if (each && !counted && !measured) questions.push(question(`Confirm how many: “${kept.slice(0, 200)}” is priced at ${(rate ?? found)?.value ?? "a price"} each.`));
        // RT-FIX-21 repair 3 (SQK-09): "Fit 3 sockets at £85" without "each" may be per socket or for all: open, asked.
        // RT-FIX-21 repair 4: any count said before "at £X" (noun-led, compound, in words or digits) other than one is asked.
        const countWords = new RegExp(`(?:^|\\s)(?:\\d{1,4}|${numberWord})(?:[\\s-]+${numberWord})?\\s+\\p{L}`, "iu").exec(kept);
        // RT-FIX-21 repair 5 (#1132 P1-5): "x3", "3x", "a pair of", "both", "a couple of", "a dozen" are counts too, and "@" is "at".
        const saidCount = !!countWords && !/^(?:\s)?(?:1|one)\s/iu.test(countWords[0]) || groupCount.test(kept);
        const atRate = !!rate && !each && (!!counted && counted.count > 1 || saidCount) && /(?:\bat|@)\s*$/iu.test(chunk.value.slice(0, rate.at));
        // SQ-ST-09: "three blinds, forty quid": a count above one with no each, per, lot or "all in" is never read either
        // way. The price stays open and the builder is asked which it is.
        // "Garden, two outside lights, supply and fit, ninety pounds": a count said earlier in the same sentence, with no
        // price of its own in between, counts for this price too.
        const sharedCount = sharedLeadCount(text, chunk.start, chunk.value.slice(0, rate ? rate.at : chunk.value.length));
        // Codex P2-7: "there's three of them in the house already, just this one" counts what is there, not this work.
        const afterCount = /^[\s,]*(?:there['’]?s|there\s+are)\s/iu.test(after) && saysMany(after) && !/\b(?:just|only)\s+(?:this|the\s+one|the\s+new)\b|\balready\b/iu.test(after);
        const countOpen = !atRate && !!rate && !each && !measured && (!!counted && counted.count > 1 && !notCountUnit.test(counted.unit) || !counted && (saysMany(chunk.value.slice(0, rate.at)) || sharedCount || afterCount
          // Codex round 3 P1-3: a price said first ("I'd charge £95 to fit the two doors") is for the work said after it.
          || /^\s*(?:pounds?|quid)?\s*(?:to|for)\s+(?!(?:the\s+)?(?:lot|pair|both|all|whole)\b)\p{L}/iu.test(chunk.value.slice(rate.at + rate.value.length)) && saysMany(chunk.value.slice(rate.at + rate.value.length))
          // "a hundred and twenty pounds for fitting both", "£95 to hang all three": the work said after says the lot.
          && !/\b(?:both|lot|pair|altogether|all)\b/iu.test(chunk.value.slice(rate.at + rate.value.length)))) && !lotSaidFor(chunk.value, text.slice(chunk.start + chunk.value.length, chunk.start + chunk.value.length + 40));
        if (atRate) questions.push(question(`Check “${kept.slice(0, 200)}”: is ${rate!.value} for each or for all of them? Confirm before quoting.`));
        else if (countOpen) {
          // The quote holds the amount, so it answers for it: no second "which work is this price for?".
          const many = counted ? counted.count === 2 ? "both" : `all ${counted.said}` : "all of them";
          questions.push(question(`Check “${chunk.value.slice(0, rate!.at + rate!.value.length).slice(-300)}”: is ${rate!.value} each or for ${many}? Confirm before quoting.`));
        }
        else if (counted && rate && !each && counted.count > 1) {
          questions.push(question(`Check “${kept.slice(0, 200)}”: ${rate.value} is kept as the price for the whole line, not for each.`));
        }
        const keepCount = counted && (!rate || each || counted.count === 1);
        return {
          description: { value: kept, provenance: chunk.inferred ? { kind: "inferred", note: "Work description assembled around the customer and site clause; check the original source" }
            : extracted(chunk.start + scopeStart, kept.length) },
          quantity: chunk.correction ? { value: null, provenance: defaulted("Spoken correction; confirm the quantity") }
            : measured ? { value: measured.count, provenance: { kind: "inferred", note: `Measured as said: ${measured.count} ${measured.unit}; confirm before quoting` } } : keepCount ? { value: String(counted.count), provenance: { kind: "inferred", note: `Spoken as “${counted.said}”; confirm before quoting` } }
            : each ? { value: null, provenance: defaulted("Priced each, but the count was not read; confirm how many") }
            : { value: "1", provenance: defaulted("One item per draft line; confirm before quoting") },
          unit: measured ? { value: measured.unit, provenance: extracted(chunk.start + measured.unitAt, measured.unitText.length) }
            : keepCount ? { value: counted.unit, provenance: extracted(chunk.start + scopeStart + counted.unitStart, counted.unit.length) }
            : { value: "item", provenance: defaulted("Draft work item; confirm before quoting") },
          unitPricePence: { value: atRate || countOpen ? null : rateValue, provenance: rateValue !== null && rate && !atRate && !countOpen
            ? extracted(rate.start, rate.value.length) : defaulted("Rate not stated exactly; never invented") },
        };
      });
      // Each correction's work words follow the line they were said after, in the order said.
      const seenWork = new Set<number>();
      lines = lines.flatMap((line, index) => [line, ...correctionWorkClauses(text, [draft.chunks[index]!], seenWork).map(work => {
        questions.push(question(correctionWorkQuestion(work.text)));
        return {
          description: { value: work.text.slice(0, 500), provenance: extracted(work.start, Math.min(work.text.length, 500)) },
          quantity: { value: null, provenance: defaulted("Said inside a correction; confirm the quantity") },
          unit: { value: null, provenance: defaulted("Said inside a correction; confirm the unit") },
          unitPricePence: { value: null, provenance: defaulted("Said inside a correction; never priced") },
        };
      })]);
    } else {
      questions.push(...draft.notes.filter(note => total.test(text) || draft.hasClarifiedContext).map(question));
      const description = trimSourceText(text);
      const kept = description.slice(0, 500);
      if (kept.length < description.length) questions.push(question("Confirm the work items; the source note is longer than one description and was shortened"));
      lines = [{
        description: { value: kept, provenance: extracted(text.indexOf(description), kept.length) },
        quantity: { value: null, provenance: defaulted("Quantity not stated in structured fixture grammar") },
        unit: { value: null, provenance: defaulted("Unit not stated in structured fixture grammar") },
        unitPricePence: { value: null, provenance: defaulted("Rate not stated; never invented") },
      }];
    }
  } else {
    lines = items.map(line => {
      const parts = cells(line.raw, line.start);
      const description = parts[0]!;
      if (!description.value) throw new CaptureFixtureError("FIXTURE_STRUCTURE_REQUIRED");
      const keptDescription = description.value.slice(0, 500);
      if (keptDescription.length < description.value.length) questions.push(question(`Confirm the description for ${keptDescription.slice(0, 160)}; it is longer than one description and was shortened`));
      const label = keptDescription.slice(0, 160);
      const attributes = parts.slice(1);
      const rateCells = attributes.filter(cell => /^(?:£|RATE:)/u.test(cell.value));
      const rate = rateCells.length === 1
        ? (rateCells[0]!.value.startsWith("RATE:") ? explicit(rateCells, "RATE:") : rateCells[0]!) : null;
      // RT-FIX-19 repair (desktop review 7309152189 P1): an ITEM line said with a correction or a withdrawal ("Cancel fit
      // door", "scratch that", "make that …", "not doing the door") never keeps its price, so it can't confirm a total.
      // Pre-review 7309408730: every other non-price cell too ("| cancel", "| NOTE: scratch that"), its label set aside.
      const said = [description.value, ...attributes.filter(cell => !/^(?:£|RATE:|QTY:|UNIT:)/u.test(cell.value)).map(cell => cell.value.replace(/^[A-Z][A-Z ]{0,30}:\s*/u, ""))];
      const withdrawn = said.some(value => { spokenCorrection.lastIndex = 0; return spokenCorrection.test(value) || itemWithdrawn.test(value); });
      if (withdrawn) questions.push(question(correctionQuestion(keptDescription)));
      // #1156 review 7309804065 P1: an ITEM said including VAT, in any cell or job-wide, is gross: never kept as net.
      const grossItem = !withdrawn && !!rate && ([description.value, ...attributes.map(cell => cell.value)].some(value => grossVatBefore.test(value) || grossVat.test(value)) || allPricesGross.test(text));
      if (grossItem) questions.push(question(grossQuestion(rate!.value.replace(/^RATE:\s*/u, ""))));
      const rateValue = rate && !withdrawn && !grossItem ? exactRate(rate.value) : null;
      if (rateCells.length && rateValue === null && !withdrawn && !grossItem) questions.push(question(`Confirm rate for ${label}`));
      const quantityCells = attributes.filter(cell => cell.value.startsWith("QTY:"));
      const quantity = explicit(quantityCells, "QTY:");
      const validQuantity = quantity && /^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/u.test(quantity.value)
        && BigInt(quantity.value.replace(".", "")) > 0n;
      if (quantityCells.length && !validQuantity) questions.push(question(`Confirm quantity for ${label}`));
      const unitCells = attributes.filter(cell => cell.value.startsWith("UNIT:"));
      const unit = explicit(unitCells, "UNIT:");
      const validUnit = unit && /^[\p{L}\p{N}][\p{L}\p{N} _²³/-]{0,39}$/u.test(unit.value);
      if (unitCells.length && !validUnit) questions.push(question(`Confirm unit for ${label}`));
      return {
        description: { value: keptDescription, provenance: extracted(description.start, keptDescription.length) },
        quantity: quantityCells.length ? {
          value: validQuantity ? quantity!.value : null,
          provenance: validQuantity ? extracted(quantity!.start, quantity!.value.length) : defaulted("Quantity needs confirmation"),
        } : { value: "1", provenance: defaulted("One item per supplied ITEM line; confirm before quoting") },
        unit: unitCells.length ? {
          value: validUnit ? unit!.value : null,
          provenance: validUnit ? extracted(unit!.start, unit!.value.length) : defaulted("Unit needs confirmation"),
        } : { value: "item", provenance: defaulted("Supplied work item; confirm before quoting") },
        unitPricePence: {
          value: rateValue,
          provenance: rateValue !== null ? extracted(rate!.start, rate!.value.length)
            : defaulted(withdrawn ? "Said with a correction or withdrawal; never kept" : grossItem ? "Said including VAT; confirm the price before VAT" : rateCells.length ? "Rate needs confirmation; never guessed" : "Rate not stated; never invented"),
        },
      };
    });
  }
  // A structured JOB: header that names exactly one amount equal to the sum of every priced ITEM row is the
  // stated job total, not unplaced work money. Any other header amount is still asked about: a second number, a
  // qualifier (deposit, plus materials, about, VAT …), a correction or alternative, or rows that do not add up.
  const statedTotal = (): JobRecordProposal["lines"][number]["unitPricePence"][] => {
    if (!items.length || titles.length !== 1 || !title || !titleValue) return [];
    const said = amounts(titleValue);
    if (said.length !== 1 || mentionedAmounts(titleValue).length !== 1 || said[0]!.pence === null) return [];
    const amount = said[0]!;
    const before = titleValue.slice(0, amount.index), after = titleValue.slice(amount.index + amount.text.length);
    if ((before + " " + after).match(/\d/u)) return [];
    if (/\b(?:vat|about|around|roughly|approx(?:imately)?|from|up\s+to|between|plus|extra|excl(?:uding|\.)?|incl(?:uding|usive|\.)?|not\s+including|materials?|parts|labou?r\s+only|supply\s+only|fit\s+only|deposits?|advance|up\s*-?\s*front|part(?:\s+|-)?payments?|stage(?:\s+payments?)?|instal(?:l)?ments?|retainer|retention|balance|first\s+payment|on\s+account|paid|payments?|received|refund(?:ed)?|owed|outstanding|scratch|scrap|forget|cancel|ignore|disregard|make\s+(?:that|it)|call\s+it|instead|actually|sorry|rather|or|then|no|not|each|per|a\s+day|an?\s+hour|weekly|monthly)\b|[+~–—/]/iu.test(titleValue)) return [];
    if (saidAmountOpen(before, after)) return [];
    // Allow-list, not deny-list (#1127 review 7306793181): the words after the amount must be exactly a total cue
    // ("£30,000 job", "£855 all in", "£1,200 total"), and the words before it only name the job. Anything else (an
    // estimate, a deduction, a withdrawal, labour only, tax …) keeps its question. "JOB: Fit door £100" names work.
    if (!/^\s*(?:job|total|all\s+in|in\s+total|altogether|for\s+the\s+(?:job|lot|whole\s+job))\s*[.!]?\s*$/iu.test(after)) return [];
    if (/[,;:()\[\]]|\b(?:estimates?|quotes?|quotation|provisional|budget|guide|ballpark|guess|for|at|minus|less|discount|off|tax|labou?r|strike|delete|remove|total|job)\s*$|\b(?:estimates?|quotes?|quotation|provisional|budget|ballpark|guess|minus|less|discount|tax|labou?r|strike|delete)\b/iu.test(before)) return [];
    if (captureWorkClause(titleValue)) return [];
    // The words before the amount are a closed vocabulary (#1127 reviews 7307029718, 7307348658): room names and a few
    // job-name words only. Capitalisation proves nothing ("Fictional Check Downpayment", "Demolish Wall"), so any other
    // word, qualifier or work keeps the question.
    const unnamed = before.replace(new RegExp(`(?<![\\p{L}])${roomPart}(?![\\p{L}])`, "giu"), " ");
    const words = before.trim().split(/\s+/u).filter(Boolean);
    if (!words.length || !unnamed.trim().split(/\s+/u).filter(Boolean).every(word => headerNameWord.test(word))) return [];
    if (words.some((_, at) => captureWorkClause(words.slice(at).join(" ")))) return [];
    // Exact decimal arithmetic: each row's quantity × pence must be whole pence, summed as integers.
    let sum = 0n;
    for (const line of lines) {
      const quantity = /^\s*(\d{1,9})(?:\.(\d{1,6}))?\s*$/u.exec(line.quantity.value ?? ""), price = line.unitPricePence.value;
      if (!quantity || price === null || !Number.isSafeInteger(price)) return [];
      const fraction = quantity[2] ?? "", scale = 10n ** BigInt(fraction.length);
      const scaled = BigInt(quantity[1]! + fraction) * BigInt(price);
      if (scaled === 0n || scaled % scale !== 0n) return [];
      sum += scaled / scale;
    }
    const total = amount.pence;
    if (total === null || !Number.isSafeInteger(total) || sum !== BigInt(total)) return [];
    return [{ value: total, provenance: extracted(title.start + title.raw.indexOf(titleValue, 4) + amount.index, amount.text.length) }];
  };
  const titleAmounts = titleValue ? mentionedAmounts(titleValue) : [];
  const stated = titleAmounts.length === 1 ? titleAmounts[0] : undefined;
  // A title total stands for the job only when every source line is a JOB or ITEM line (no unpriced work said
  // around them) and its wording excludes nothing ("plus materials", "labour only").
  const structuredOnly = text.split(/\r?\n/u).every(line => !line.trim() || /^\s*(?:JOB|ITEM):/u.test(line));
  const wholeJobPrice = titles.length === 1 && stated?.pence !== null && stated !== undefined && structuredOnly
    // RT-FIX-19 round 5: a deposit, stage or part payment is never the whole-job price.
    && !/\b(?:vat|about|around|roughly|approx(?:imately)?|from|up\s+to|between|plus|extra|excl(?:uding|\.)?|not\s+including|materials?|parts|labou?r\s+only|supply\s+only|fit\s+only|deposits?|advance|up\s*-?\s*front|part(?:\s+|-)?payments?|stage(?:\s+payments?)?|instal(?:l)?ments?|retainer|retention|balance|first\s+payment|on\s+account|paid|payments?|received|refund(?:ed)?|owed|outstanding|budget|estimate|estimated|quote|quoted|guide|provisional|ballpark)\b|[+~–—]|\d\s*-\s*£?\d/iu.test(titleValue!)
    && !/^\s*to\b/iu.test(titleValue!.slice(stated.index + stated.text.length))
    && !saidAmountOpen(titleValue!.slice(0, stated.index), titleValue!.slice(stated.index + stated.text.length))
    && fixedLinesMatchTotal(lines, stated.pence)
    // #1127 allow-lists: the header must also be a plain stated total of the ITEM rows.
    && statedTotal().some(total => total.value === stated.pence)
    ? { pence: stated.pence, provenance: extracted(title!.start + title!.raw.indexOf(titleValue!, 4) + stated.index, stated.text.length) }
    : undefined;
  const fieldHolds = fieldRecapHolds(text, amounts);
  if (fieldHolds.length) {
    lines = lines.map(line => isHeldFieldPrice(fieldHolds, line.unitPricePence.value, line.unitPricePence.provenance)
      ? { ...line, unitPricePence: { value: null, provenance: defaulted("Confirm whether this named work is in scope before quoting") } } : line);
    questions.push(...fieldHolds.map(item => question(item.question)));
  }
  // XM-1: a price whose basis is unsettled (each or all, a weekend multiplier, an hourly rate after a call-out) stays open.
  const rateHeld = applyRateBasisHolds(rateBasisHolds(text, amounts), lines,
    line => ({ ...line, unitPricePence: { value: null, provenance: defaulted("The price basis was not settled; confirm the price") } }));
  lines = rateHeld.lines;
  questions.push(...rateHeld.questions.map(value => question(value)));
  // XM-6: a supplier's price or a material not charged for is never the price of the work.
  const supplierHeld = applySupplierPriceHolds(supplierPriceHolds(text, amounts), lines,
    line => ({ ...line, unitPricePence: { value: null, provenance: defaulted("A supplier's price or uncharged material; confirm the price") } }));
  lines = supplierHeld.lines;
  questions.push(...supplierHeld.questions.map(value => question(value)));
  // XM-4: prices for options the customer hasn't chosen between are never saved as fixed prices.
  const optionHeld = applyOptionPriceHolds(optionPriceHolds(text, amounts), lines,
    line => ({ ...line, unitPricePence: { value: null, provenance: defaulted("One of several options not yet chosen; confirm the price") } }));
  lines = optionHeld.lines;
  questions.push(...optionHeld.questions.map(value => question(value)));
  // XM-5: a minimum charge, an insurance excess or a deposit is never the price of the work.
  const minimumHeld = applyMinimumChargeHolds(minimumChargeHolds(text, readingPlaced(amounts, lines.map(line => line.unitPricePence))), lines,
    line => ({ ...line, unitPricePence: { value: null, provenance: defaulted("A minimum charge, excess or deposit; confirm the price") } }));
  lines = minimumHeld.lines;
  questions.push(...minimumHeld.questions.map(value => question(value)));
  // XM-9: an amount said as an aside (a bundle offer, work done or free, a base rate, a cut-off or included figure) stays open.
  const asideHeld = applyAsidePriceHolds(asidePriceHolds(text, amounts), lines,
    line => ({ ...line, unitPricePence: { value: null, provenance: defaulted("An amount said as an aside; confirm the price") } }));
  lines = asideHeld.lines;
  questions.push(...asideHeld.questions.map(value => question(value)));
  for (const { index, said } of revisedPriceLines(text, lines.map(line => ({ description: line.description.value, pence: line.unitPricePence.value,
      count: Number(line.quantity?.value ?? 1) || 1, start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : text.indexOf(line.description.value) })))) {
    const line = lines[index]!;
    lines[index] = { ...line, unitPricePence: { value: null, provenance: defaulted("The price was changed or left unsure; confirm it") } };
    questions.push(question(revisedPriceQuestion(said, line.description.value)));
  }
  // SQ-ST-07: a materials or labour half is never saved as the whole line.
  if (!items.length) lines = partPriced(text, lines, extracted, defaulted, value => questions.push(question(value)));
  questions.push(...unplacedAmountQuestions(text, [...lines.map(line => line.unitPricePence),
    ...(wholeJobPrice ? [{ value: wholeJobPrice.pence, provenance: wholeJobPrice.provenance }] : [])],
    questions.map(item => item.question.value)).map(question));
  questions.push(...withdrawnWorkQuestions(text, lines, questions.map(item => item.question.value)).map(question));
  for (const { index, said } of excludedWorkLines(text, lines.map(line => line.unitPricePence.value === null ? null : { description: line.description.value, pence: line.unitPricePence.value }))) {
    const line = lines[index]!;
    lines[index] = { ...line, unitPricePence: { value: null, provenance: defaulted("Said to be outside the job; confirm before pricing") } };
    questions.push(question(excludedWorkQuestion(said, line.description.value)));
  }
  const wholeQuoteDiscounts: string[] = [];
  for (const { index, said } of discountedLines(text, lines.map(line => line.unitPricePence.value === null ? null : { description: line.description.value, pence: line.unitPricePence.value,
    start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : -1 }), wholeQuoteDiscounts)) {
    const line = lines[index]!;
    lines[index] = { ...line, unitPricePence: { value: null, provenance: defaulted("A discount was said; confirm the price after it") } };
    questions.push(question(discountQuestion(said, line.description.value)));
  }
  for (const said of new Set(wholeQuoteDiscounts)) questions.push(question(wholeQuoteDiscountQuestion(said)));
  // RT-FIX-21 repair 4 (SQK-14): every row left without a price gets a price question of its own.
  for (const line of lines) {
    if (line.unitPricePence.value !== null) continue;
    const words = line.description.value.trim().slice(0, 60);
    // Only a row whose own words say a number or currency (a price that was said but not read: "two fifty", "for 5",
    // "six hundred bounds", "£ 300"); a row said with no price keeps the existing behaviour (its pins).
    if (!saysPriceNumber(line.description.value)) continue;
    // A row whose amount is already asked about (by its words or its source position) needs no second question.
    if (mentionedAmounts(line.description.value).some(amount => questions.some(item => mentionsAmount(item.question.value, amount.text)))) continue;
    if (words && !questions.some(item => item.question.value.includes(words))) questions.push(question(`Confirm price: ${line.description.value.slice(0, 450)}`));
  }
  for (const { index, said } of estimatedPriceLines(text, lines.map(line => ({ pence: line.unitPricePence.value, count: Number(line.quantity?.value ?? 1) || 1,
    start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : text.indexOf(line.description.value) })))) {
    const line = lines[index]!;
    lines[index] = { ...line, unitPricePence: { value: null, provenance: defaulted("An allowance, estimate or range was said; confirm the price") } };
    questions.push(question(estimatedPriceQuestion(said, line.description.value)));
  }
  for (const line of lines) {
    const price = line.unitPricePence, span = price.provenance.kind === "extracted" ? price.provenance.span : null;
    if (price.value !== null && span && bareAmountPrice(text.slice(span.start, span.end)))
      questions.push(question(bareAmountQuestion(text.slice(span.start, span.end), price.value, line.description.value)));
  }
  // #1354/#1355 desktop review P2: a total confirmed before a price was held must still match the lines left.
  // #1398 desktop review P2-5: a total left out that way is still asked about, never silently dropped.
  // Codex round 3 P2-8: a JOB total left out because a hold changed the lines is still asked about, never dropped silently.
  const keptWhole = wholeJobPrice && fixedLinesMatchTotal(lines, wholeJobPrice.pence) ? wholeJobPrice : undefined;
  if (wholeJobPrice && !keptWhole) questions.push(...unplacedAmountQuestions(text, lines.map(line => line.unitPricePence),
    questions.map(item => item.question.value)).map(question));
  return {
    title: titleValue && title
      ? { value: titleValue, provenance: extracted(title.start + title.raw.indexOf(titleValue, 4), titleValue.length) }
      : plainTitle && (punctuatedWorkTitle(text, plainTitle) || !captureWorkClause(text) && !captureWorkClause(plainTitle.value)
        && !amounts(plainTitle.value).length && (!unpunctuatedSpeech(text) || namedClause(plainTitle.value))) ? { value: plainTitle.value, provenance: extracted(plainTitle.start, plainTitle.value.length) }
      : roomsTitle && lines.length > 1 ? { value: roomsTitle, provenance: { kind: "inferred" as const, note: "Named from the rooms said; no job title was stated" } }
      : { value: "Work described in your words", provenance: defaulted("No job title was stated") },
    lines,
    // XM-9 desktop review P2-8: the stated JOB total is checked again against the lines left after every hold.
    ...(keptWhole ? { wholeJobPrice: keptWhole } : {}),
    materials: [{ description: { value: "Review materials required", provenance: {
      kind: "inferred", note: "Suggestion for human review only",
    } } }],
    questions,
  };
}

// SQ-ST-07: "Fascias and soffits, labour seven hundred, materials five hundred and forty pounds": a price said in parts
// (labour, materials, parts, mortar, paint …) is never saved as one half of the line. A sentence that says a part with
// another figure keeps its rows open and asks, unless it also states the whole ("so three ninety", "total £442"):
// then the stated whole is the line's price.
const partFigure = `(?:£\\s?\\d[\\d,]*(?:\\.\\d{1,2})?|\\d[\\d,]*(?:\\.\\d{1,2})?|(?:(?:a|an)(?=[\\s-]+(?:hundred|thousand|grand))|one|${numberWord})(?:[\\s-]{1,4}(?:and\\s+|an['’]?\\s+)?(?:${numberWord}|hundred|thousand|grand)){0,8})(?:\\s*(?:pounds?|quid|p)(?![\\p{L}]))?`;
const partStrong = "(?:labou?r(?:['’]s)?|materials?|parts)";
const partNoun = "(?:the\\s+)?(?:mortar|grout|adhesive|sealant|sundries|fittings|underlay|beading|sand\\s+and\\s+cement|paint|timber|slabs|consumables|flue\\s+kit|rad|radiator|boiler|socket|fan|valve|laminate|porcelain|channel|unit|tap)";
// A noun is a part only when said as one: "the rad itself is £85", "paint's on me at £95", "mortar and that's £30".
const partBefore = new RegExp(`(?<![\\p{L}])(?:${partStrong}(?:\\s{1,3}(?:is|are|at|of|about|say|could\\s+be)){0,3}|${partNoun}(?:['’]s|\\s+itself(?:\\s+is)?|\\s+(?:is|are)|\\s+and\\s+that['’]?s|\\s+and\\s+(?:sundries|fittings|beading|sealant|adhesive|sand))(?:\\s{1,3}(?:on\\s+me\\s+at|another|about|at)){0,3})[\\s,]{1,4}(?:another\\s+)?${partFigure}`, "giu");
const partAfter = new RegExp(`${partFigure}\\s{1,3}(?:for\\s+(?:the\\s+)?)?(?:parts|materials|labou?r|in\\s+fittings|for\\s+clips)(?![\\p{L}])`, "giu");
// A row that begins with a part: "labour's £3,200", "paint's on me at £95", "and materials £40".
const partLead = new RegExp(`^[\\s,]{0,4}(?:(?:and|plus|then)\\s{1,3})?(?:${partBefore.source}|${partAfter.source})`, "iu");
const partStrongWord = new RegExp(`(?<![\\p{L}])${partStrong}(?![\\p{L}])`, "iu");
const partNounWord = new RegExp(`(?<![\\p{L}])${partNoun}(?![\\p{L}])`, "iu");
// A part word in a price's own clause: labour, materials or parts anywhere; a part noun only after the clause's first
// word, which is the work verb in "then paint wall £300" (a job of its own, not the paint).
// Desktop review #1314 round 2: a clause led by a work verb ("and fit the radiator £300") is a job of its own, so a bare
// part noun in it is the job's object, never a part of an earlier price.
const partSaid = (clause: string) => {
  if (partStrongWord.test(clause)) return true;
  const own = clause.split(/[,;](?!\d{3})/u).at(-1)!.replace(/^[\s.:]*(?:(?:then|and|so|also|next|plus)\s+)*/iu, "");
  if (workClause(own, true)) return false;
  return partNounWord.test(clause.replace(/^[\s,.;:]*(?:(?:then|and|so|also|next|plus)\s+)*[\p{L}'’-]+/iu, ""));
};
const figureWords = new RegExp(`(?<![\\p{L}\\d])${partFigure}`, "giu");
// #1314 desktop review (after merge) P1-4: "I'll supply the bracket, thirty quid, and fit it for forty" says the price in
// a supply part and a fitting part ("supply and fit" said together is one price, never two parts).
// Only the builder supplying a thing ("supply the bracket", "supplying them"), never a supply noun ("32 amp supply,
// fitted £950"), "supply only", or the customer supplying it ("customer's supplying them, fitting's £650").
const supplyThenFit = /(?<!\b(?:customer|client|homeowner|owner|they|he|she|they['’]re|he['’]s|she['’]s)['’]?s?\s+(?:(?:is|are|will|['’]ll)\s+)?)\bsuppl(?:y|ying|ied)\s+(?:the|a|an|it|them|those|that|this|all|my|our)\b(?!\s+(?:and|&|n['’]?)\s+fit)(?:[^.!?;\n]|\.(?=\d)){0,120}?\bfit(?:ting|ted)?\b/iu;
// Lane C (#1403 desktop round 1): the other order, "Fit the bracket for £40 and supply it for thirty quid".
const fitThenSupply = /\bfit(?:ting)?\s+(?:the|a|an|my|our)\b(?:[^.!?;\n]|\.(?=\d)){0,120}?\bsuppl(?:y|ying)\s+(?:it|them|those|that)\b/iu;
// A row that is only the other half of a supply and fit ("fit it", "supply it for thirty quid").
// #1401 desktop review round 4 P2-4: "fit those 3 doors" counts other things, so a digit only counts as a price.
const pairHalf = /^\s*(?:and\s+|then\s+)?(?:fit(?:ting)?|suppl(?:y|ying))\s+(?:it|them|that|those)(?=\s*(?:[,.;:!?]|$|(?:in|on|up|for|as|too|and|after|later|then|at)\b|£|\d(?![\d,.]*\s+(?!(?:pounds?|quid|squid|grand|k)\b)\p{L})))/iu;
// P2-5: "£300 for labour and materials" names both parts of one inclusive price, not two prices.
// #1401 desktop review P1-1: "labour plus materials on top" adds a part still to price, so it is not inclusive.
// #1401 desktop review round 3 P1-2: "labour and materials charged separately" (or "are extra", "not included") adds a
// part still to price too.
// #1401 desktop review round 4 P1-1 and P1-3: only clearly inclusive wording ("for labour and materials." or "… all in",
// "included", "together"), never "cost extra" or "plus materials on top" after it.
const partsTogether = /\b(?:labou?r|materials?|parts)\s*(?:and|&|n['’]?)\s*(?:labou?r|materials?|parts)\b(?=\s*(?:$|[,.;:!?]|(?:all\s+in|(?:are\s+|is\s+)?included|inclusive|together|both|for\s+the\s+(?:lot|job))\b))/giu;
// #1401 desktop review round 5 P1-1: conservative. Any add-on word anywhere in the window ("…, plus materials on top",
// "cost extra") means the parts are not one inclusive price, so the builder is asked.
const addOnSaid = /\b(?:plus|extra|on\s+top|separate(?:ly)?|additional|excluded|not\s+included|as\s+well|to\s+come|tbc|after(?:wards)?|later|on\s+top)\b/iu;
// #1401 desktop review round 6 P1-1: conservative. The inclusive wording counts only when it is tied straight to this
// line's own price ("£300 for labour and materials", "twenty five quid parts and labour", "labour and materials £300") and nothing but closing words follow it;
// "I still need to price parts and materials" or "…, add fifteen for hinges" keeps the builder asked.
const inclusiveTail = /^[\s,.;:!?]*(?:(?:all\s+in|(?:are\s+|is\s+)?included|inclusive|together|both|for\s+the\s+(?:lot|job))\b[\s,.;:!?]*)?$/iu;
// #1401 desktop review round 7 P1-1 and P1-2 (conservative): and only when nothing else in the window names a part or a
// figure ("labour still to price, £300 for parts and materials", "add fifteen for hinges, £300 for parts and labour").
// A house number in an address ("at 9 Notreal Road") is not a figure.
// #1401 desktop review round 8 P1-1: an outstanding or work cost ("fitting still to price") is another part too.
const otherPartOrFigure = /\b(?:labou?r|materials?|parts|fitting|installation|installing|supply|supplying|price|\p{L}*priced|pricing|still|outstanding|later|separate(?:ly)?|added|extra|tbc)\b|\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|tenner|fiver|quid|pounds?)\b/iu;
const addressNumber = /\b\d+[a-z]?\s+(?:\p{Lu}[\p{L}'’-]*\s+){1,3}(?:Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Close|Drive|Dr|Way|Crescent|Place|Court|Gardens|Grove|Terrace|Mews|Row|Hill|Park|View|Walk|Square)\b/gu;
const tiedToPrice = (window: string, own: { start: number; end: number }) => [...window.matchAll(partsTogether)].some(match => {
  const end = match.index + match[0].length;
  const others = (window.slice(0, Math.min(own.start, match.index)) + " " + window.slice(Math.max(own.end, end))
    + " " + window.slice(Math.min(own.end, end), Math.max(own.start, match.index))).replace(addressNumber, " ");
  // #1401 desktop review round 9 P1-1: another clause said before the price ("Fit the door, hinges unpriced, £300 …") is
  // another cost, whatever its words.
  if (otherPartOrFigure.test(others) || (window.slice(0, Math.min(own.start, match.index)).match(/[,;:]/gu) ?? []).length > 1) return false;
  return (/^\s*(?:pounds?|quid)?\s*(?:(?:for|covers?|covering|including|incl?\.?)\s+(?:the\s+|all\s+the\s+|both\s+)?)?$/iu.test(window.slice(own.end, Math.max(own.end, match.index))) && match.index >= own.end
    || end <= own.start && /^\s*(?:(?:is|are|comes?\s+to|together|all\s+in)\s*)*[,:\u2013\u2014-]?\s*$/iu.test(window.slice(end, own.start)))
    && inclusiveTail.test(window.slice(Math.max(end, own.end)));
});
function partPriced<L extends JobRecordProposal["lines"][number]>(text: string, lines: L[],
  extracted: (start: number, length: number) => L["unitPricePence"]["provenance"], defaulted: (note: string) => L["unitPricePence"]["provenance"],
  ask: (question: string) => void): L[] {
  const out = [...lines];
  const startOf = (line: L) => line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null;
  // Desktop review #1314 round 3: "inc. VAT", "excl. VAT" and "V.A.T." are one phrase, never a sentence end.
  const ends = [...text.matchAll(/(?<!\b(?:inc|incl|excl|approx|v|v\.\s?a))\.(?!\d)|[!?;\n]/giu)].map(match => match.index);
  const asked = new Set<string>();
  // A row that is only another part ("supply and apply, labour's £3,200"), with no spoken correction in it.
  // Pre-review #1314 P1-1: only a row that STARTS with a part is part-only ("tile the splashback labour £120" is work).
  const partOnly = lines.map(row => { spokenCorrection.lastIndex = 0;
    // #1314 desktop review (after merge) P1-3: read the row's own source words up to its price ("paint’s £40"), since the
    // shortened description ("paint’s") no longer holds the figure.
    const said = row.description.provenance.kind === "extracted" && row.unitPricePence.provenance.kind === "extracted"
      && row.unitPricePence.provenance.span.end > row.description.provenance.span.start
      ? text.slice(row.description.provenance.span.start, row.unitPricePence.provenance.span.end) : row.description.value;
    const part = !spokenCorrection.test(row.description.value) && partLead.test(said.slice(0, 200));
    spokenCorrection.lastIndex = 0; return part; });
  out.forEach((line, index) => {
    const price = line.unitPricePence;
    if (price.value === null || price.provenance.kind !== "extracted") return;
    const span = price.provenance.span;
    // #1314 desktop review (after merge) P1-1: a description rebuilt without the customer's details ("Paint walls for
    // Mr Example at 9 Notreal Road, labour £200 …") is inferred; its price's own words still anchor the window.
    const from = startOf(line) ?? span.start;
    // The line's own words: from its description to the end of its sentence, never into the next row's words.
    const sentenceEnd = ends.find(end => end >= span.end) ?? text.length;
    // A following row that is only another part of this price ("paint's on me at £95", "so £635") stays in the window.
    const fragment = (other: L) => partLead.test(other.description.value.slice(0, 200))
      || /^\s*(?:plus|so|and|that['’]?s|labou?r|materials?|parts)\b/iu.test(other.description.value)
      // P1-4: "… supply the bracket, thirty quid, and fit it for forty": fitting "it" is the same item's other part.
      // #1401 desktop review P2-8: "fit those doors" names other work, so only a bare "it/them/that/those" is the same item.
      || pairHalf.test(other.description.value);
    const next = out.slice(index + 1).find(other => { const start = startOf(other); return start !== null && start > from && !fragment(other); });
    const nextStart = next ? startOf(next)! : undefined;
    // Never back into an earlier row's words, unless that row is only another part ("labour's £3,200" before
    // "the paint and scaffold comes to £1,850, so £5,050 altogether"): the window starts after the last other row.
    const earlier = lines.slice(0, index).filter((_row, other) => !partOnly[other])
      .flatMap(row => [row.description.provenance, row.unitPricePence.provenance])
      .reduce((last, said) => said.kind === "extracted" && said.span.end <= from ? Math.max(last, said.span.end) : last, -1);
    // P1-3: a row that is only another part ("paint’s £40" after "labour one hundred and twenty") reads back to its
    // sentence start, so the other part is in its window.
    // Only when nothing but filler sits between the clause start and the part ("and the hall paint's £90" names other work).
    // #1401 desktop review P1-3: a join said only with "and" straight after the other part's figure ("labour one hundred
    // and twenty and paint's £40") is filler too.
    const back = text.slice(Math.max(0, from - 80), from);
    const lastFigure = [...back.matchAll(figureWords)].filter(match => /\d|pounds?|quid|hundred|thousand|grand|ty\b/iu.test(match[0])).at(-1);
    const readBack = partOnly[index] && (/(?:^|[,;:])\s*(?:(?:and|then|plus|so|with|the)\s+)*$/iu.test(back)
      || !!lastFigure && /^[\s,;:]*(?:(?:and|then|plus|so|with|the)\s+)*$/iu.test(back.slice(lastFigure.index + lastFigure[0].length)));
    // #1401 desktop review P2-6: reading back stops at the work this part belongs to (the last row that is not only a
    // part), so "Fit outside light £180, paint the kitchen, labour …, paint’s £40" leaves the light's price alone.
    const workRow = lines.slice(0, index).findLastIndex((_row, other) => !partOnly[other]);
    const workStart = workRow >= 0 ? startOf(lines[workRow]!) ?? -1 : -1;
    // Lane C (#1403): "fit it" after "Supply the bracket, thirty" is the same item's other half, so it reads back too.
    // Only when the work before says the other half ("Supply the bracket, thirty and fit it"), never "the customer is buying
    // it so I'll just fit it, forty pounds labour".
    const pairBack = pairHalf.test(line.description.value) && workStart >= 0
      && (/^\s*(?:and\s+|then\s+)?fit/iu.test(line.description.value) ? /\bsuppl(?:y|ying)\s+(?:the|a|an|my|our)\b/iu : /\bfit(?:ting)?\s+(?:the|a|an|my|our)\b/iu).test(text.slice(workStart, from));
    const sentenceStart = Math.max((ends.filter(end => end < from).at(-1) ?? -1) + 1, from - 300, readBack || pairBack ? workStart : earlier);
    const to = Math.min(sentenceEnd, nextStart ?? text.length, span.end + 300);
    const window = text.slice(sentenceStart, to), at = sentenceStart;
    const supplyFit = supplyThenFit.test(window) || fitThenSupply.test(window);
    if (!partBefore.test(window) && !partAfter.test(window) && !supplyFit) { partBefore.lastIndex = 0; partAfter.lastIndex = 0; return; }
    partBefore.lastIndex = 0; partAfter.lastIndex = 0;
    // Desktop review #1314 P1-3: a correction inside the parts ("labour £120, paint's £40, sorry £50") never leaves one
    // half saved; the line stays open (and no stated whole is promoted).
    spokenCorrection.lastIndex = 0;
    const corrected = spokenCorrection.test(window);
    spokenCorrection.lastIndex = 0;
    // Pre-review #1314 P1-1: this row's own price must itself be said as a part ("labour £540"); a row priced as a whole
    // ("fit outside light £120") next to another job's parts keeps its own price and never takes their whole.
    const own = { start: span.start - at, end: span.end - at };
    const saidBefore = amounts(window.slice(0, own.start)).reduce((last, amount) => Math.max(last, amount.index + amount.text.length), 0);
    const partMatches = [...window.matchAll(partBefore), ...window.matchAll(partAfter)];
    if (!partMatches.some(match => match.index <= own.start && match.index + match[0].length >= own.end)
      && !partSaid(window.slice(saidBefore, own.end)) && !(supplyFit && /\b(?:suppl|fit)/iu.test(window.slice(saidBefore, own.end)))) return;
    // Two figures at least: a part and something else (another part, or a price).
    const figures = [...window.matchAll(figureWords)].filter(match => (/\d|pounds?|quid|hundred|thousand|grand|\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/iu.test(match[0])
      // #1401 desktop review round 5 P1-2: conservative. A bare number before a labour-only price ("3 doors", "40 towards
      // hinges") is always a second figure, so the builder is asked.
      // #1401 desktop review P1-4: "fit it for fifteen" is a price however small, said after "for" or "at".
      || /\b(?:for|at|plus|another)\s+$/iu.test(window.slice(Math.max(0, match.index - 8), match.index)) && /^[\p{L}\s-]+$/u.test(match[0].trim())
        // #1401 desktop review round 4 P2-5: "for two hours" is a duration, not a price.
        && !/^\s+(?:hours?|hrs?|days?|weeks?|mins?|minutes?|coats?|metres?|meters?|feet|foot|ft|mm|cm|men|people|blokes|lads)\b/iu.test(window.slice(match.index + match[0].length)))
      // #1401 desktop review P1-2: only a count before this row's price; "plus 40 for hinges" after it is another figure.
      // #1401 desktop review round 3 P1-1: "40 for hinges" is a price, so a count needs a counted thing after it.
      // #1401 desktop review P2-7: a house number ("at 9 Notreal Road") is an address, never a figure.
      && !(/^\d+[a-z]?$/iu.test(match[0].trim()) && /^\s+(?:\p{Lu}[\p{L}'’-]*\s+){1,3}(?:Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Close|Drive|Dr|Way|Crescent|Place|Court|Gardens|Grove|Terrace|Mews|Row|Hill|Park|View|Walk|Square)\b/u.test(window.slice(match.index + match[0].length))));
    // P1-2: "labour sixty quid, fan’s fifteen": two figures each said as a named part count, even under twenty.
    const namedParts = new Set(partMatches.map(match => match.index)).size;
    // "plus a few quid for clips", "materials I'll price when I've measured": a part said without a figure counts too.
    const unpriced = /\b(?:a\s+few\s+(?:quid|pounds|bob)|a\s+bit\s+(?:extra|more|on\s+top))\b/iu.test(window)
      || new Set([...(addOnSaid.test(window) || !tiedToPrice(window, own) ? window : window.replace(partsTogether, " ")).matchAll(/\b(labou?r|materials?|parts)\b/giu)].map(match => match[1]!.toLowerCase().replace(/s$|ou/gu, m => m === "ou" ? "o" : ""))).size > 1;
    if (figures.length < 2 && namedParts < 2 && !unpriced && !corrected) return;
    // Desktop review #1314 round 7, narrowed: a whole said after the parts ("so £160") is never promoted onto this line,
    // because which work it covers cannot be told from the words ("for the kitchen and hall", "for both rooms"). The line
    // stays open and the builder is asked for this work's whole price.
    for (const [other, row] of out.entries()) {
      // An earlier row this function already settled keeps its answer.
      if (other === index || other < index && row !== lines[other] || row.unitPricePence.value === null || row.unitPricePence.provenance.kind !== "extracted") continue;
      const priceAt = row.unitPricePence.provenance.span.start;
      if (priceAt >= at && priceAt < to) out[other] = { ...row, unitPricePence: { value: null, provenance: defaulted("Said in parts (labour, materials …); never one half") } };
    }
    out[index] = { ...line, unitPricePence: { value: null, provenance: defaulted("Said in parts (labour, materials …); never one half") } };
    // Desktop review #1314 round 4: the excerpt is budgeted so the whole question fits the 500-character proposal limit.
    const partsAsk = "”. That price is said in parts (labour, materials …): what is the whole price for this work? Confirm before quoting.";
    // UTF-16 units, as the schema counts them, never splitting a surrogate pair (desktop review #1314 round 6 P2).
    const excerpt = window.trim().slice(0, 500 - "You said “".length - partsAsk.length);
    const quoted = /[\uD800-\uDBFF]$/.test(excerpt) ? excerpt.slice(0, -1) : excerpt;
    if (!asked.has(quoted)) {
      asked.add(quoted);
      ask(`You said “${quoted}${partsAsk}`);
    }
  });
  return out;
}
// “Hang the mirror for £112. The mirror is not included.” A later sentence that takes priced work out of
// the job means the price is not kept: the line is left open and the builder is asked (#1260 desktop review).
const excludedSubject = /^(?:(?:but|and|oh|so|actually)[\s,]+)?(?:(?:the|that|this|those|these)\s+)?(.{1,80}?)(?:\s+(?:is|are|was|were|won['’]t\s+be|will\s+not\s+be|(?=not\s))|\s*['’](?:s|re))(?:\s+|(?=n['’]t\s)|(?<=\s)(?=not\s))(?:not\s+(?:included|part\s+of|in\b|being\s+done|on\s+the)|n['’]t\s+(?:included|part\s+of|in\b|being\s+done)|isn['’]t\s+(?:included|part\s+of)|out\s+of\s+(?:scope|the\s+(?:job|quote))|excluded|off\s+the\s+(?:list|job|quote)|(?:being\s+)?(?:done|fitted|supplied|handled|sorted)\s+(?:separately|by\s+(?:others|someone\s+else|the\s+(?:customer|client|owner)))|separate\b|(?<=\bbe\s)(?:included|part\s+of|done\b|in\b))/iu;
const strongNotCharged = new RegExp(String.raw`^(?:\bleave\s+(?:them|it|those)\s+off\b(?!\s+(?:the|my|your|our)\b)|\bcross\s+(?:that|it|them)(?:\s+one)?\s+out\b|\bnot\s+on\s+(?:mine|my\s+quote|the\s+quote)\b|\b(?:they|he|she)\s+pays?\s+(?:(?:the\s+)?[\p{L}-]+\s+(?:company\s+)?)?direct\b)`, "iu");
const notCharged = /\b(?:was|were)\s+going\s+to\b|\bwould\s+(?:be|have\s+been|charge|cost)\b|\bnormally\b|\busually\b|\balready\s+(?:had|paid|taken|charged)\b|\b(?:i['’]ve|we['’]ve)\s+(?:already\s+)?had\b|\bbut\s+(?:you|they|he|she|the\s+(?:customer|client|owner)|the\s+council)(?:['’](?:re|s|ve)|\s+(?:are|is|have|has|will|said|pay))?\s+(?:pay(?:s|ing)?|buy(?:s|ing)?|supply(?:ing)?|supplies|doing|do|direct|said|decided|want(?:s)?|happy|keeping|getting|sorting|having|gone|leave|leaving)\b|\bthrow(?:ing)?\s+(?:it|that|them)\s+in\b|\bno\s+charge\b|\bfor\s+free\b|\bon\s+the\s+house\b|\bso\s+not\s+the\b|\bleave\s+(?:them|it|those)\s+off\b(?!\s+(?:the|my|your|our)\b)|\bcross\s+(?:that|it|them)(?:\s+one)?\s+out\b|\bnot\s+on\s+(?:mine|my\s+quote|the\s+quote)\b|\b(?:they|he|she)\s+pays?\s+(?:(?:the\s+)?[\p{L}-]+\s+(?:company\s+)?)?direct\b/giu;
const cancelledLead = /^(?:(?:actually|oh|no|wait|sorry|right|ok|okay|so|and|but|hang\s+on|on\s+second\s+thoughts?)[\s,]+)*(?:scrap|forget(?:\s+about)?|ditch|knock\s+off)\s+(?:the\s+|that\s+|those\s+|these\s+|my\s+|our\s+)?(?!that\b|it\b|them\b|this\b|all\b|everything\b)([\p{L}'’ -]{3,60}?)(?:\s+(?:then|now|altogether|for\s+now|off|after\s+all))?$/iu;
const excludedLead = /^(?:(?:but|and|oh|so)[\s,]+)?(?:not\s+including|excluding|except(?:\s+for)?|leave\s+out|leaving\s+out)\s+(?:the\s+)?(.{1,80}?)[\s,]*$/iu;
/** Indexes of priced lines whose work a later sentence says is not in the job, with the sentence that says so. */
export function excludedWorkLines(text: string, priced: readonly ({ description: string; pence: number } | null)[]): { index: number; said: string }[] {
  const found: { index: number; said: string }[] = [];
  const descriptions = priced.map(line => line?.description ?? null);
  // “The dishwasher was going to be £70 but they're doing it.” “Normally I'd charge £200 … but I'll throw it in.”
  // A price said as what it would have been, or as paid elsewhere, is not a charge on this quote (SQ-ST-02).
  for (const trigger of text.matchAll(notCharged)) {
    // The figure meant is the nearest one in the same clause: after "was going to be"/"normally"/"already paid",
    // before "but they're buying it" (one clause back allowed there).
    // "but they're buying it" points back; "was going to be"/"would be"/"normally" point forward; "already paid" either way.
    // Strong words ("so leave them off", "cross that one out", "they pay the scaffold company direct") reach back across commas in the sentence.
    const strong = strongNotCharged.test(trigger[0]);
    const direction = strong || /^but\b/iu.test(trigger[0]) ? "back" : /^(?:was|were|would|normally|usually|so\s+not)\b/iu.test(trigger[0]) ? "forward" : "near";
    const start = Math.max(0, trigger.index - 90), end = Math.min(text.length, trigger.index + trigger[0].length + 60);
    const amount = amounts(text.slice(start, end)).map(item => ({ ...item, at: start + item.index }))
      .filter(item => item.pence !== null && (direction === "back" ? item.at < trigger.index : direction === "forward" ? item.at > trigger.index : true))
      // Same clause only: no sentence or comma break between the figure and the words about it.
      .filter(item => !(strong ? /[.!?\n;]/u : /[.!?\n;,]/u).test(text.slice(Math.min(item.at + item.text.length, trigger.index), Math.max(item.at, trigger.index + trigger[0].length))))
      .sort((a, b) => Math.abs(a.at - trigger.index) - Math.abs(b.at - trigger.index))[0];
    if (!amount) continue;
    const from = Math.max(0, text.lastIndexOf(",", Math.min(amount.at, trigger.index) - 1) + 1, Math.min(amount.at, trigger.index) - 80);
    const clause = text.slice(from, Math.max(amount.at + amount.text.length, trigger.index + trigger[0].length) + 40);
    const clauseWords = new Set((clause.toLowerCase().match(/\p{L}{3,}/gu) ?? []).map(word => word.replace(/s$/u, "")));
    for (const [index, line] of priced.entries()) {
      if (!line || line.pence !== amount.pence || found.some(item => item.index === index)) continue;
      if ((line.description.toLowerCase().match(/\p{L}{3,}/gu) ?? []).some(word => !/^(?:the|and|for|with|new|fit|old)$/u.test(word) && clauseWords.has(word.replace(/s$/u, ""))))
        found.push({ index, said: clause.trim().slice(0, 200) });
    }
  }
  for (const sentence of text.split(/[.!?\n;]+/u)) {
    const words = sentence.trim();
    if (!words || words.length > 200 || amounts(words).length) continue;
    const subject = excludedSubject.exec(words)?.[1] ?? excludedLead.exec(words)?.[1];
    if (!subject) continue;
    matchObjects(subject, words);
  }
  // “Actually scrap the toilet, they're keeping it.” A later cancellation of named work (SQ-ST-02).
  // Clause and row positions are found once, so a long note stays linear (#1334 pre-review P1).
  let rowStarts: number[][] | undefined, rowStems: Set<string>[] | undefined;
  const stem = (word: string) => word.toLowerCase().replace(/(?:ing|s)$/u, "");
  for (const piece of text.matchAll(/[^.!?\n;,]+/gu)) {
    const clause = piece[0];
    const words = clause.trim();
    if (!words || words.length > 200 || amounts(words).length) continue;
    const subject = cancelledLead.exec(words)?.[1];
    if (!subject) continue;
    const at = piece.index;
    // "Scrap the radiator. Actually no, put it back in." keeps it.
    if (/^[\s,.;!?-]*(?:actually\s+)?(?:no|wait)?[\s,]*(?:put\s+(?:it|them)\s+back|keep\s+(?:it|them)|leave\s+(?:it|them)\s+in|scratch\s+that|ignore\s+that)/iu.test(text.slice(at + clause.length, at + clause.length + 60))) continue;
    // Only the latest priced line said before the cancellation that names the object.
    const starts = rowStarts ??= priced.map(line => line ? startsOf(text, line.description) : []);
    const stems = rowStems ??= priced.map(line => new Set((line?.description.match(/\p{L}{3,}/gu) ?? []).map(stem)));
    // Every word of the named work must be in the row ("the kitchen tap" never clears "Fit an outside tap");
    // two rows that both fit are left alone for the builder (RT-FIX-19 keeps tied cancellations open).
    const named = (subject.match(/\p{L}{3,}/gu) ?? []).filter(word => !/^(?:the|and|all|any|one|bit)$/iu.test(word)).map(stem);
    if (!named.length) continue;
    const fits: number[] = [];
    for (let index = 0; index < priced.length && fits.length < 2; index++) {
      if (!priced[index] || !named.every(word => stems[index]!.has(word)) || found.some(done => done.index === index)) continue;
      const from = lastStartAtOrBefore(starts[index]!, at);
      if (from >= 0 && from < at) fits.push(index);
    }
    if (fits.length === 1) found.push({ index: fits[0]!, said: words });
  }
  return found;
  function matchObjects(subject: string, words: string) {
    // Match the excluded object (the subject's last word, "gate" in "the front gate"), never a shared modifier ("front").
    // Each listed object counts ("the mirror and the shelf", "the mirror in the hall").
    const objects = subject.toLowerCase().split(/\s*,\s*|\s+(?:and|or|plus|in|on|of|for|from|with|at|by|upstairs|downstairs)\s+/u)
      .map(part => part.match(/\p{L}+/gu)?.at(-1)?.replace(/s$/u, "")).filter((word): word is string => !!word && word.length >= 3 && !/^(?:the|a|an)$/u.test(word));
    if (!objects.length) return;
    for (const [index, description] of descriptions.entries()) {
      if (description === null || found.some(item => item.index === index)) continue;
      if ((description.toLowerCase().match(/\p{L}+/gu) ?? []).some(word => objects.includes(word.replace(/s$/u, "")))) found.push({ index, said: words });
    }
  }
}
// Every start of `needle` in `text` (overlapping, like lastIndexOf finds), in order. Empty needles start everywhere.
function startsOf(text: string, needle: string): number[] {
  const starts: number[] = [];
  if (!needle) { for (let i = 0; i <= text.length; i++) starts.push(i); return starts; }
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) starts.push(at);
  return starts;
}
// Same answer as text.lastIndexOf(needle, at) given startsOf(text, needle): the last start at or before `at`, or -1.
function lastStartAtOrBefore(starts: number[], at: number): number {
  let low = 0, high = starts.length - 1, best = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid]! <= at) { best = starts[mid]!; low = mid + 1; } else high = mid - 1;
  }
  return best;
}
export const excludedWorkQuestion = (said: string, description: string) =>
  `You said “${said.slice(0, 160)}”. Confirm whether “${description.slice(0, 160)}” is in the job before pricing it.`;
// SQ-ST-04 (7 Dec stress test): "I'll knock fifty off the toilet", "10% off the floor if they book this month",
// "round the fitting down to £250 if you're paying cash", "or four fifty if it's cash", "knock ten percent off the lot".
// A discount said for priced work means the saved price is not the final one: that row (or every row, for
// "the lot") is left open and the builder is asked for the price after the discount. Never applied by guessing.
const discountCue = /\b(?:knock(?:ing)?|tak(?:e|ing)|do(?:ing)?|give|giving|chop|shave)\s+(?:(?:it|them|you)\s+)?(?:£\s?\d[\d,.]*|\d[\d,.]*\s*(?:%|percent|per\s+cent|pounds?|quid)?|(?:a\s+(?:bit|few\s+quid|couple\s+of\s+quid|tenner|fiver|score)|some|ten|fifteen|twenty|twenty[\s-]five|thirty|forty|fifty|sixty|seventy|eighty|ninety|a\s+hundred|one\s+hundred|five|hundred)(?:\s+(?:percent|per\s+cent|%|pounds?|quid|odd))?)\s+off\b|\b\d+(?:\.\d+)?\s*(?:%|percent|per\s+cent)\s+off\b|\b(?:half\s+price|at\s+cost|discount(?:ed)?|round\s+(?:it|that|the\s+[\p{L}-]+(?:\s+[\p{L}-]+)?)\s+down)\b|\bor\s+(?:just\s+)?(?:£\s?)?[\p{L}\d.,-]+(?:\s+[\p{L}\d.,-]+){0,3}\s+if\s+(?:it['’]?s|he|she|they|you)(?:['’]re)?\s*(?:pays?|paying|is|are)?\s*(?:in\s+)?cash\b/giu;
const wholeQuote = /^(?:the\s+)?(?:lot|whole\s+(?:lot|job|thing|bill|quote)|everything|total|bill|quote|job|all\s+of\s+it|overall)\b/iu;
// The sentence around a position: its start and end, from the stop positions found once ("." "!" "?" ";" newline).
export function sentenceBounds(text: string): (at: number) => { start: number; end: number } {
  // #1310 desktop r3 P1: a decimal point ("£10.50") belongs to its amount, not a sentence stop.
  const points = amountPoints(text);
  const stops = [...text.matchAll(/[.!?\n;]/gu)].map(match => match.index).filter(at => !points.has(at));
  return at => {
    let low = 0, high = stops.length;
    while (low < high) { const mid = (low + high) >> 1; if (stops[mid]! < at) low = mid + 1; else high = mid; }
    return { start: low > 0 ? stops[low - 1]! + 1 : 0, end: low < stops.length ? stops[low]! : text.length };
  };
}
export function discountedLines(text: string, priced: readonly ({ description: string; pence: number; start?: number } | null)[], wholeQuoteDiscounts: string[] = []): { index: number; said: string }[] {
  const found: { index: number; said: string }[] = [];
  // #1310 desktop r2 P1-2: each row's own source position, so a repeated description ("Fit door" in two rooms) is not
  // placed at its first occurrence.
  const at = priced.map(line => line ? line.start !== undefined && line.start >= 0 ? line.start : text.indexOf(line.description) : -1);
  const sentenceAround = sentenceBounds(text);
  for (const cue of text.matchAll(discountCue)) {
    // #1310 pre-review P1-1: sentence bounds come from stop positions found once, and every scan below is capped,
    // so a long note with many cues stays linear.
    const { start: sentenceStart, end: sentenceEnd } = sentenceAround(cue.index);
    const said = text.slice(sentenceStart, sentenceEnd).trim();
    const after = text.slice(cue.index + cue[0].length, Math.min(sentenceEnd, cue.index + cue[0].length + 200)).replace(/^\s*(?:off\s+)?/iu, "");
    const roundTarget = /^round\s+(?:the\s+)?([\p{L}-]+(?:\s+[\p{L}-]+)?)\s+down$/iu.exec(cue[0])?.[1];
    const halfTarget = /^(?:half\s+price|at\s+cost)$/iu.test(cue[0]) ? /\b(?:do|doing)\s+(?:the\s+)?([\p{L}-]+(?:\s+[\p{L}-]+)?)\s+$/iu.exec(text.slice(Math.max(sentenceStart, cue.index - 120), cue.index))?.[1]
      ?? /^\s*(?:on|for)\s+(?:the\s+)?([\p{L}-]+(?:\s+[\p{L}-]+)?)/iu.exec(after)?.[1] : undefined;
    // #1310 desktop r2 P1-1: the whole named object ("the front bedroom window"), up to four words, ending before a
    // joining word ("… the fence and twenty off the shed", "… the door if they pay cash").
    const offTarget = /^(?:the\s+|your\s+|that\s+)?([\p{L}-]+(?:\s+(?!(?:if|for|and|or|when|as|because|so|but|on|in|to|with|then|now|please|too|as\s+well)\b)[\p{L}-]+){0,3})/iu.exec(after)?.[0];
    let targets: number[];
    if (/^(?:that|it|those|them|this)(?:\s+one)?\b/iu.test(after) || /^(?:the\s+)?(?:price|labour|cost)\b/iu.test(after) || !after.trim() && !roundTarget && !halfTarget || offTarget && wholeQuote.test(offTarget) || /\bif\s+(?:he|she|they|you)\b[^.!?\n;]{0,80}?\b(?:cash|book|go\s+ahead)\b/iu.test(after) && !roundTarget && !halfTarget && !offTarget) {
      // "or four fifty if it's cash" and "if he pays cash I'll knock ten percent off": the row(s) said in this sentence,
      // or every row when the discount is for the lot.
      const inSentence = at.flatMap((from, index) => from >= sentenceStart && from < sentenceEnd ? [index] : []);
      // A discount off the lot or the total is a quote discount: the rows keep their prices and the builder is asked.
      if (offTarget && wholeQuote.test(offTarget) || !inSentence.length) { wholeQuoteDiscounts.push(said); continue; }
      // "…but I'll knock ten percent off that one": only the row said just before.
      const nearest = inSentence.filter(index => at[index]! < cue.index).sort((a, b) => at[b]! - at[a]!)[0];
      targets = /^(?:that|it|this)(?:\s+one)?\b/iu.test(after) && nearest !== undefined ? [nearest] : inSentence;
    } else {
      const object = (roundTarget ?? halfTarget ?? offTarget ?? "").toLowerCase().match(/\p{L}{3,}/gu)?.filter(word => !/^(?:the|your|that|this|our|their|his|her|for|and)$/u.test(word)).map(word => word.replace(/(?:ing|s)$/u, ""));
      if (!object?.length) continue;
      const head = object.at(-1)!;
      const rowWords = (line: { description: string }) => (line.description.toLowerCase().match(/\p{L}{3,}/gu) ?? []).map(word => word.replace(/(?:ing|s)$/u, ""));
      targets = priced.flatMap((line, index) => line && rowWords(line).includes(head) ? [index] : []);
      // #1310 desktop P1-1: "£10 off the front door" with a front and a back door: every said word must match, so the
      // back door is never chosen. The same work said twice: the one said nearest before the discount. Rows that
      // share the head word but none says all of it: each is left open and asked, never guessed.
      // A row whose label left the object out ("Plinth and cornice, supply and fit, £190"): the one row whose own
      // sentence says every word of it.
      if (!targets.length) {
        const cueSentence = sentenceAround(cue.index).start;
        const said = priced.flatMap((line, index) => {
          if (!line || at[index]! < 0) return [];
          const own = sentenceAround(at[index]!);
          if (own.start === cueSentence) return [];
          const words = (text.slice(own.start, own.end).toLowerCase().match(/\p{L}{3,}/gu) ?? []).map(word => word.replace(/(?:ing|s)$/u, ""));
          return object.every(word => words.includes(word)) ? [index] : [];
        });
        if (said.length === 1) targets = said;
      }
      const whole = targets.filter(index => object.every(word => rowWords(priced[index]!).includes(word)));
      if (whole.length) {
        const before = whole.filter(index => at[index]! >= 0 && at[index]! < cue.index).sort((a, b) => at[b]! - at[a]!);
        targets = whole.length > 1 && before.length ? [before[0]!] : whole;
      }
    }
    for (const index of targets) if (priced[index] && !found.some(item => item.index === index)) found.push({ index, said });
  }
  return found;
}
export const wholeQuoteDiscountQuestion = (said: string) =>
  `You said “${said.slice(0, 200)}”. The prices are kept as said; add the discount to the quote if it applies.`;
export const discountQuestion = (said: string, description: string) =>
  `You said “${said.slice(0, 200)}”. Confirm the price for “${description.slice(0, 160)}” after the discount.`;

// Recognition-only fallback for unsupported money words (for example singular
// "pound" and "three grand"). It creates questions, never numeric prices. The
// word-chain bound prevents an unpriced number-word stream causing quadratic work, and a digit run is tried only
// from its first digit (H1 SQ-04: "1,"x25,000 took 3.3 s here).
const mentionWord = `(?:${numberWord}|a|an['’]|an|and|hundred|hunner|thousand|million|billion|half|quarter|point|dozen|couple)`;
const moneyMention = new RegExp(`(?:[£€$][^\\s;!?|]+|(?:(?<!\\d[,.]?)\\d[\\d,.]*|${mentionWord})(?:[\\s-]+${mentionWord}){0,25}\\s+(?:pounds?|quid|grand|euros?|dollars?|pence)(?![\\p{L}]))`, "giu");
export function mentionedAmounts(text: string): Amount[] {
  const exact = amounts(text);
  const exactLengths = new Map(exact.map(amount => [amount.index, amount.text.length]));
  const fallback = [...text.matchAll(moneyMention)].filter(match => (exactLengths.get(match.index) ?? -1) < match[0].replace(/[.,]$/u, "").length)
    .map(match => ({ text: match[0].replace(/[.,]$/u, ""), index: match.index, pence: null }));
  return [...exact, ...fallback];
}

/** Source positions of amount occurrences that the questions quote. A quoted amount is tied to one occurrence by
 * the longest run of question words around it that also appears in the source; that run must hold at least one
 * letter or digit besides the amount, or the amount alone is not identity and covers nothing. A run found at more
 * than one occurrence is ambiguous and covers nothing. Binary search keeps it near-linear.
 */
function coveredOccurrences(text: string, questions: string[], sourceAmounts: Amount[]): Set<number> {
  const at = new Map(sourceAmounts.map(amount => [amount.index, amount]));
  const covered = new Set<number>();
  const has = (segment: string) => text.includes(segment);
  // An earlier amount question names its own source span: it covers exactly those occurrences. The grouped form
  // ("You said “X” N times …") covers N occurrences of that exact wording, listed spans first.
  const spanned = /^You said “([^”]*)”(?: (\d+) times)? \(source characters ([\d, -]+)(?: and \d+ more)?\)/gu;
  for (const asked of questions) {
    for (const match of asked.matchAll(spanned)) {
      const said = match[1]!.replace(/…$/u, ""), times = match[2] ? Number(match[2]) : 1;
      let left = times;
      for (const [, first, last] of match[3]!.matchAll(/(\d+)-(\d+)/gu)) {
        const amount = at.get(Number(first) - 1);
        if (left > 0 && amount && amount.index + amount.text.length === Number(last) && amount.text.startsWith(said) && !covered.has(amount.index)) { covered.add(amount.index); left--; }
      }
      for (const amount of sourceAmounts) {
        if (left <= 0 || !match[2]) break;
        if (amount.text === said && !covered.has(amount.index)) { covered.add(amount.index); left--; }
      }
    }
  }
  for (const asked of questions) {
    for (const quoted of mentionedAmounts(asked)) {
      const start = quoted.index, end = start + quoted.text.length;
      if (!has(quoted.text)) continue;
      const longest = (limit: number, piece: (k: number) => string) => {
        let low = 0, high = limit;
        while (low < high) { const mid = (low + high + 1) >> 1; if (has(piece(mid))) low = mid; else high = mid - 1; }
        return low;
      };
      const left = longest(start, k => asked.slice(start - k, end));
      const right = longest(asked.length - end, k => asked.slice(start, end + k));
      let from = start - left, to = end + right;
      if (!has(asked.slice(from, to))) { if (left >= right) to = end; else from = start; }
      const context = asked.slice(from, to), offset = start - from;
      if (!/[\p{L}\p{N}]/u.test(context.slice(0, offset) + context.slice(offset + quoted.text.length))) continue;
      // The quote must locate exactly one occurrence: words said twice ("Total £100 deposit" in a header and an ITEM)
      // are ambiguous, so neither is covered and each keeps its own question (#1127 review 7307348658).
      const places: number[] = [];
      for (let found = text.indexOf(context); found >= 0 && places.length < 2; found = text.indexOf(context, found + 1)) {
        const amount = at.get(found + offset);
        if (amount && amount.text === quoted.text) places.push(amount.index);
      }
      if (places.length === 1) covered.add(places[0]!);
    }
  }
  return covered;
}

/** A price can be left open, but its words must remain visible in an explicit question.
 * Use source spans rather than equal numeric values: two mentions are two obligations.
 */
/** The same amount, never a longer one that starts with it: "£100" is not asked about by a question that says "£1000". */
// SQ-ST-03 (7 Dec stress test): "allow a provisional sum of £500 for any rotten joists", "PC sum £1,200 for the
// appliances", "a ballpark of eighty quid", "£900, or maybe £1,100, depends on the scaffold", "two to three hundred",
// "shouldn't be more than £180", "materials roughly fifty". An allowance, estimate or range is never saved as a fixed
// price: the row stays with its price open and the builder is asked. The figure is never chosen by guessing.
const estimateCue = /\b(?:provisional|p\.?\s?c\.?\s+sum|prime\s+cost|contingency|allow(?:ance)?|ballpark|budget\s+(?:of|for)|or\s+maybe|or\s+so\b|depend(?:s|ing)|(?:shouldn['’]?t|should\s+not|won['’]?t|not)\s+be\s+more\s+than|no\s+more\s+than|up\s+to(?=\s+(?:£|\d[\d,.]*\s*(?:pounds?|quid|k)\b|(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\s+(?:hundred|thousand|grand|quid|pounds?)\b))|anywhere\s+from|or\s+more|at\s+least(?!\s+(?:a|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?!(?:pounds?|quid|grand|hundred|thousand|k)\b)[\p{L}]+)|probably|somewhere\s+(?:between|around|near)|between(?=\s+(?:£\s?\d|\d|a\s+hundred|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b[^.!?\n;]{0,30}?\s+and\s+(?:£\s?\d|\d|a\s+hundred|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b)(?=[^.!?\n;,]{0,50}?(?:£|\b(?:pounds?|quid|grand|hundred|thousand|k)\b))|roughly|approx(?:imately|\.)?|give\s+or\s+take|\d+ish|(?:ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)ish|estimat\w*|guess\w*|could\s+be|might\s+be|until\s+(?:he|she|they|i|we)\b|once\s+(?:it['’]?s|he|she|they|i|we)\b|final\s+price|to\s+be\s+confirmed|tbc|in\s+the\s+region\s+of|about|around)\b|(?:£\s?\d[\d,.]*|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|too|a\s+hundred|hundred))\s+(?:to|or)\s+(?:£\s?\d|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\s+(?:hundred|thousand|grand|quid|pounds?)\b)|\b(?:ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety),\s+(?:ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\s+(?:quid|pounds?)\b/giu;
export function estimatedPriceLines(text: string, rows: readonly { pence: number | null; count: number; start: number }[]): { index: number; said: string }[] {
  const starts = rows.map(row => row.start).filter(start => start >= 0).sort((a, b) => a - b);
  const found: { index: number; said: string }[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.pence === null || row.start < 0) continue;
    // The row's own words: from its start to the next row or the end of its sentence, capped.
    const next = starts.find(start => start > row.start) ?? text.length;
    // #1316 desktop r3 P1: a named allowance said early in a long row reads on to its sentence end (bounded), so an
    // amount after character 300 is still seen.
    const head = text.slice(row.start, Math.min(next, row.start + 300));
    const tail = /\b(?:provisional|p\.?\s?c\.?\s+sum|prime\s+cost|contingency|allowance)\b/iu.test(head) && !/[.!?\n;](?=\s|$)/u.test(head)
      ? text.slice(row.start, Math.min(next, row.start + 2000)) : head;
    const stop = tail.search(/[.!?\n;](?=\s|$)/u);
    const own = stop < 0 ? tail : tail.slice(0, stop);
    const said = amounts(own);
    // The cue must belong to this row's price: the amount just after it ("about £300", "provisional sum of £500"),
    // the amount just before it ("£900, or maybe…", "£120, depending"), or one inside it ("two to three hundred").
    const belongs = [...own.matchAll(estimateCue)].some(cue => {
      const end = cue.index + cue[0].length;
      // Leading cues ("provisional sum of", "about") take the amount after; trailing ones ("depending", "or so") the
      // amount before; linking ones ("or maybe", "up to", "two to three hundred") either.
      const trailing = /^(?:until|once|final|to\s+be|tbc|or\s+so|or\s+more|give)/iu.test(cue[0]);
      const linking = /^(?:or\s+maybe|depend|provisional|p\.?\s?c|prime|contingency|allowance|(?:shouldn|should|won|not|no)\b)/iu.test(cue[0]) || /(?:\s(?:to|or)\s|,\s)/iu.test(cue[0]);
      // "about twenty slates, £200" and "roughly forty square metres at £35": a rough count, not a rough price.
      const tight = /^(?:about|around|roughly|approx|probably)/iu.test(cue[0]) ? 2 : /^(?:provisional|p\.?\s?c|prime|contingency|allow|budget)/iu.test(cue[0]) ? 40 : 25;
      // A named allowance ("provisional sum for replacing the rotten joists under the kitchen floor, £500") binds to
      // the first amount after it in the row's own clause, however long the words between (#1316 desktop P1).
      const named = /^(?:provisional|p\.?\s?c|prime|contingency|allowance)/iu.test(cue[0]);
      const first = said.find(amount => amount.index >= end);
      const near = said.filter(amount =>
        !trailing && amount.index >= end && (amount.index - end <= tight || named && amount === first && !/,\s*and\b|\band\s+the\b/iu.test(own.slice(end, amount.index)))
        || amount.index < end && amount.index + amount.text.length > cue.index
        || (trailing || linking) && amount.index + amount.text.length <= cue.index && (cue.index - (amount.index + amount.text.length) <= (trailing ? 60 : named ? 3 : 25)
          // #1316 desktop r2 P1: "£300, as a provisional sum", "£500 - that's a PC sum": a short connector, nothing else.
          || named && /^[\s,–—-]*(?:(?:as|is|for|that['’]?s|it['’]?s|which\s+is|being)\s+)?(?:(?:a|an|the|my|your)\s+)?$/iu.test(own.slice(amount.index + amount.text.length, cue.index)))
          && !/,\s*and\b|\band\s+the\b/iu.test(own.slice(amount.index + amount.text.length, cue.index)));
      return near.some(amount => amount.pence === row.pence || row.count > 1 && amount.pence === row.pence! * row.count);
    });
    if (belongs) found.push({ index, said: own.trim() });
  }
  return found;
}
// A question is at most 500 characters in both schemas: the quote is cut first.
export const estimatedPriceQuestion = (said: string, description: string) => {
  const named = description.slice(0, 160);
  const ask = (quote: string) => `You said “${quote}”. That is an allowance, estimate or range, not a fixed price. Confirm the price for “${named}”, or keep it as a provisional sum.`;
  const room = 500 - ask("").length;
  return ask(said.length > room ? `${said.slice(0, room - 1)}…` : said);
};
export function mentionsAmount(question: string, amount: string): boolean {
  // RT-FIX-21 repair 5 (#1132 P2-10): a plain case-insensitive search with the same digit boundaries, never a RegExp
  // built from the amount (40,000 digits made one too large to compile).
  const haystack = question.toLowerCase(), needle = amount.toLowerCase();
  if (!needle) return false;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    const after = haystack.slice(at + needle.length, at + needle.length + 2);
    if (!/\p{N}/u.test(haystack[at - 1] ?? "") && !/^(?:\p{N}|[.,]\p{N})/u.test(after)) return true;
  }
  return false;
}
/** RT-FIX-19 round 5: which said amounts each question owns. A question owns an amount it cites by position
 * ("source characters 44-47"), or one inside words it quotes. When the same figure is said twice ("Make that £120.
 * Paint wall £120."), quoting one occurrence never answers for the other. Linear in the text per question. */
export function ownedAmounts(text: string, questions: readonly string[], said: readonly { index: number; text: string }[]): Set<number>[] {
  // Said amounts are not always in source order; search them by position, report their own indexes.
  const order = said.map((_, index) => index).sort((a, b) => said[a]!.index - said[b]!.index);
  const starts = order.map(index => said[index]!.index);
  const firstAtOrAfter = (at: number) => { let lo = 0, hi = starts.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid]! < at) lo = mid + 1; else hi = mid; } return lo; };
  return questions.map(question => {
    const owned = new Set<number>();
    for (const cited of question.matchAll(/source characters (\d+)-(\d+)/gu)) {
      const at = firstAtOrAfter(Number(cited[1]) - 1), amount = order[at] === undefined ? undefined : said[order[at]!];
      if (amount && amount.index === Number(cited[1]) - 1 && amount.index + amount.text.length === Number(cited[2])) owned.add(order[at]!);
    }
    // RT-FIX-19 round 6: a "Confirm price: <words>" question owns the occurrences inside its own words too.
    const priceWords = /^Confirm price: (.{1,450}?)(?:; confirm what the stated amount includes\.)?$/u.exec(question)?.[1];
    for (const quoted of [...question.matchAll(/“([^”]{1,400})”/gu), ...(priceWords ? [[priceWords, priceWords]] : [])]) {
      const words = quoted[1]!.replace(/…$/u, "");
      if (!words) continue;
      // RT-FIX-19 round 8 (desktop review 7309772300 P2): quoted words said more than once can't tell which occurrence
      // they mean, so they own none; each occurrence keeps its own position question.
      const first = text.indexOf(words);
      if (first < 0 || text.indexOf(words, first + 1) >= 0) continue;
      for (let k = firstAtOrAfter(first); k < order.length && said[order[k]!]!.index + said[order[k]!]!.text.length <= first + words.length; k++) owned.add(order[k]!);
    }
    return owned;
  });
}
/** A correction question whose quoted words are one stretch of the source (a joined, repeated correction is not). */
export function quotesItsCorrection(question: string, text: string): boolean {
  const quoted = (/^A spoken correction was made: “([^”]{1,400})”/u.exec(question)?.[1]
    ?? /^Confirm price: (.{1,450}?)(?:; confirm what the stated amount includes\.)?$/u.exec(question)?.[1])?.replace(/…$/u, "");
  return !!quoted && text.includes(quoted);
}
/**
 * Accounting safety net (coordinator, 1 Dec 12:35; pre-reviews 7311344930 P1-3/P1-4): any priced line whose name is said
 * again after a withdrawal verb ("Also cancel the door and roof, fit a fence £500") gets a question unless one already
 * names it, whatever the clause boundaries made of the cancellation. Bounded: 200 withdrawals, 120 characters each.
 */
export function withdrawnWorkQuestions(text: string, lines: readonly { description: { value: string; provenance: { kind: string; span?: { start: number } } }; unitPricePence: { value: number | null } }[],
  questions: readonly string[]): string[] {
  const nameWords = (value: string) => (value.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter(word => !withdrawnFiller.has(word) && !spokenVerb.test(word));
  const asked: string[] = [];
  let seen = 0;
  for (const verb of text.matchAll(/\b(?:cancel|scratch|scrap|forget(?:\s+about)?)\b/giu)) {
    if (++seen > 200) break;
    if (/\b(?:don['’]?t|dont|do\s+not|never|not)\s+$/iu.test(text.slice(Math.max(0, verb.index - 12), verb.index))) continue;
    const clause = text.slice(verb.index + verb[0].length, verb.index + verb[0].length + 120).split(/[.;!?]|£|\d|\b(?:then|next)\b/iu, 1)[0]!;
    const named = new Set(nameWords(clause));
    if (!named.size) continue;
    for (const line of lines) {
      const start = line.description.provenance.span?.start;
      if (line.unitPricePence.value === null || start === undefined || start >= verb.index) continue;
      const description = line.description.value.trim();
      if (!nameWords(description).some(word => named.has(word))) continue;
      const short = description.slice(0, 80);
      if ([...questions, ...asked].some(question => question.includes(short))) continue;
      asked.push(`Check “${short}”: you said “${(verb[0] + clause).trim().slice(0, 120)}”. Is this work cancelled? Confirm it before quoting.`);
    }
  }
  return asked;
}
const withdrawnFiller = new Set("the and that this those these them its our my all also with from into then next please just about now new old some".split(" "));

export function unplacedAmountQuestions(text: string, prices: JobRecordProposal["lines"][number]["unitPricePence"][], questions: string[]): string[] {
  const placed = new Set(prices.flatMap(price => price.value !== null && price.provenance.kind === "extracted"
    ? [`${price.provenance.span.start}:${price.provenance.span.end}`] : []));
  // Each unplaced occurrence needs its own question, and a question covers only the occurrence it quotes: its own
  // words around the amount must locate that occurrence in the source (#1127 reviews 7306563150, 7306895569). Two
  // questions quoting the same ITEM "£100" cover that one occurrence, never a header "£100" elsewhere.
  const sourceAmounts = mentionedAmounts(text);
  const covered = coveredOccurrences(text, questions, sourceAmounts);
  // RT-FIX-19 round 5/7: a correction question owns the amounts its quote locates by position.
  const corrections = questions.filter(question => quotesItsCorrection(question, text));
  // Accounting safety net (coordinator, 1 Dec 12:35; pre-review 7311344930 P1-1): an amount said after a withdrawal verb
  // inside a correction's quote ("Cancel the door, the new boiler £2000") is never covered by that correction alone. It
  // gets its own "which work is this price for?" question, so it can't vanish into the cancellation.
  const afterWithdrawal = (question: string) => {
    const quoted = /^A spoken correction was made: “([^”]{1,400})”/u.exec(question)?.[1]?.replace(/…$/u, "");
    const at = quoted ? text.indexOf(quoted) : -1, verb = quoted ? withdrawal.exec(quoted) : null;
    return at >= 0 && verb ? at + verb.index : Infinity;
  };
  if (corrections.length) ownedAmounts(text, corrections, sourceAmounts).forEach((set, which) => {
    const from = afterWithdrawal(corrections[which]!);
    for (const index of set) if (sourceAmounts[index]!.index < from) covered.add(sourceAmounts[index]!.index);
  });
  // Pre-review 7311619670: position-independent. An amount anywhere after the withdrawal verb inside a withdrawal's
  // quote ("… the new boiler £2000 and the flue") is uncovered again unless a question other than a correction holds it.
  const withdrawalSpans = corrections.flatMap(question => {
    const quoted = /^A spoken correction was made: “([^”]{1,400})”/u.exec(question)?.[1]?.replace(/…$/u, "");
    const from = afterWithdrawal(question);
    return quoted && from !== Infinity ? [{ from, end: text.indexOf(quoted) + quoted.length }] : [];
  });
  if (withdrawalSpans.length) {
    const others = coveredOccurrences(text, questions.filter(question => !/^A spoken correction was made: /u.test(question)), sourceAmounts);
    for (const amount of sourceAmounts) if (withdrawalSpans.some(span => amount.index >= span.from && amount.index < span.end) && !others.has(amount.index)) covered.delete(amount.index);
  }
  // No occurrence is silently covered by another occurrence's question.
  // One occurrence per source position: exact and fallback recognition of "£100-" are the same occurrence, placed
  // when either reading is placed, and asked once with its longest wording (#1127 review 7307029718).
  // RT-FIX-21 repair 4/5: "£12/m" and the "£12" inside it are one said price, asked about once (the longer reading);
  // one sorted sweep (#1132 P2-9).
  const inside = new Set<number>();
  let maxEnd = -1, maxStart = -1;
  for (const amount of [...sourceAmounts].sort((a, b) => a.index - b.index || b.text.length - a.text.length)) {
    const end = amount.index + amount.text.length;
    if (maxEnd >= end && maxStart < amount.index) inside.add(amount.index);
    if (!placed.has(`${amount.index}:${end}`) && end > maxEnd) { maxEnd = end; maxStart = amount.index; }
  }
  const byStart = new Map<number, Amount>();
  const placedStart = new Set<number>();
  for (const amount of sourceAmounts) {
    if (placed.has(`${amount.index}:${amount.index + amount.text.length}`)) placedStart.add(amount.index);
    const seen = byStart.get(amount.index);
    if (!seen || amount.text.length > seen.text.length) byStart.set(amount.index, amount);
  }
  const open = new Map<string, Amount[]>();
  for (const amount of [...byStart.values()].sort((a, b) => a.index - b.index)) {
    if (placedStart.has(amount.index) || covered.has(amount.index) || inside.has(amount.index)) continue;
    const key = amount.text.toLowerCase();
    const list = open.get(key);
    if (list) list.push(amount); else open.set(key, [amount]);
  }
  const span = (amount: Amount) => `${amount.index + 1}-${amount.index + amount.text.length}`;
  const one = (amount: Amount) => `You said “${amount.text.slice(0, 380)}${amount.text.length > 380 ? "…" : ""}” (source characters ${span(amount)}). Which work is this price for? Confirm it before quoting.`;
  // Up to five occurrences of a wording are asked one by one; more share one question naming them (bounded output).
  return [...open.values()].flatMap(found => found.length <= 5 ? found.map(amount => ({ at: amount.index, text: one(amount) })) : [{ at: found[0]!.index, text: grouped(found) }])
    .sort((a, b) => a.at - b.at).map(entry => entry.text);
  function grouped(found: Amount[]) {
    const said = `${found[0]!.text.slice(0, 200)}${found[0]!.text.length > 200 ? "…" : ""}`;
    const listed = found.slice(0, 8).map(span).join(", ") + (found.length > 8 ? ` and ${found.length - 8} more` : "");
    return `You said “${said}” ${found.length} times (source characters ${listed}). Which work is each price for? Confirm them before quoting.`;
  }
}

// SQ-ST-05 (7 Dec stress test): "Combi boiler swap, £2,600. Hang on, £2,800, it's the bigger model", "seventy pounds or was
// it ninety, I'll check", "Splashback, ninety quid, hang on, make it a hundred and ten", "Item two again, six hundred and
// fifteen", "round it to two six", "knock the charger down to nine fifty". A price changed or left unsure after it was
// said is never kept as the first figure: that row is left open and the builder is asked. Never chosen by guessing.
const revisedCue = /\b(?:or\s+(?:was\s+it|is\s+it|maybe|say|more\s+like)|i['’]?ll\s+(?:have\s+to\s+)?check|(?:no\s+)?sorry|hang\s+on|hold\s+on|actually|oh\s+wait|wait|make\s+(?:it|that)|i\s+said\s+[\p{L}\d£,. -]{1,40}?\s+but|(?:i['’]?ll\s+)?round\s+(?:it|that)(?:\s+(?:down|up))?\s+to|knock\s+(?:the\s+)?[\p{L}-]+(?:\s+[\p{L}-]+)?\s+down\s+to|going\s+back\s+over\s+it|item\s+[\p{L}\d]+\s+again|no,?\s+it['’]?s)\b/giu;
const revisedNumber = new RegExp(`(?:£\\s?\\d|\\b\\d{2,}|\\b(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|a\\s+hundred)\\b)`, "iu");
const newWorkAfterCue = /\b(?:forgot|forgotten|missed|also|another|plus|add(?:ed)?|and\s+(?:the|a|an)\s+[\p{L}-]+\s+(?:is|at|for))\b/iu;
const revisedFiller = new Set(["the", "and", "for", "off", "now", "its", "it's", "that", "this", "then", "was", "too", "but", "not", "one", "two", "six", "ten", "can", "you", "your", "our", "their", "with", "from", "pound", "pounds", "quid", "grand", "down", "make", "knock", "sorry", "actually", "wait", "said", "say", "all", "just", "also", "fit", "new", "per", "each", "into", "out", "let", "put", "get", "got", "yes", "yeah", "okay", "right", "well", "maybe", "hang", "hold", "check", "price", "call", "round"]);
export function revisedPriceLines(text: string, rows: readonly { description: string; pence: number | null; count: number; start: number }[]): { index: number; said: string }[] {
  const found: { index: number; said: string }[] = [];
  const stops = /[.!?\n;]/u;
  // #1315 desktop r2 P1-2: a decimal point ("£100.50") is not a sentence stop.
  const decimal = (at: number) => text[at] === "." && /\d/u.test(text[at - 1] ?? "") && /\d/u.test(text[at + 1] ?? "");
  const stopAt = [...text.matchAll(/[.!?\n;]/gu)].map(match => match.index).filter(at => !decimal(at));
  const pieces = (slice: string) => slice.replace(/(?<=\d)\.(?=\d)/gu, "").split(stops).length;
  const sentenceOf = (at: number) => {
    let low = 0, high = stopAt.length;
    while (low < high) { const mid = (low + high) >> 1; if (stopAt[mid]! < at) low = mid + 1; else high = mid; }
    return { start: low > 0 ? stopAt[low - 1]! + 1 : 0, end: low < stopAt.length ? stopAt[low]! : text.length };
  };
  // #1315 desktop r3 P1-1: three-letter names count ("hob", "tap", "bin"); filler words do not.
  const stem = (words: string) => (words.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter(word => !revisedFiller.has(word)).map(word => word.replace(/(?:ing|s)$/u, ""));
  // #1315 desktop r3 P1-2: a row's words include the room heading said just before it ("Kitchen. Fit door £100").
  // Worked out once per row (long notes stay linear).
  const ends = rows.map(line => line.start >= 0 ? line.start + line.description.length : -1);
  const wordsOf = new Map<number, string[]>();
  const order = rows.flatMap((line, at) => line.start >= 0 ? [at] : []).sort((a, b) => rows[a]!.start - rows[b]!.start);
  const position = new Map(order.map((at, place) => [at, place]));
  const rowWords = (at: number) => {
    const cached = wordsOf.get(at);
    if (cached) return cached;
    const row = rows[at]!;
    let before = -1;
    for (const [other, line] of rows.entries()) if (line.start >= 0 && line.start < row.start && ends[other]! > before) before = ends[other]!;
    const heading = text.slice(Math.max(before, row.start - 60, 0), row.start);
    const words = [...stem(row.description), ...stem(heading.replace(/^[^.!?\n;]*[.!?\n;]?/u, before < 0 ? "$&" : ""))];
    wordsOf.set(at, words);
    return words;
  };
  for (const cue of text.matchAll(revisedCue)) {
    // Linear on long notes: sentence bounds come from stop positions found once, and every slice is capped.
    const { start: sentenceStart, end: sentenceEnd } = sentenceOf(cue.index);
    // A cue straight after a semicolon or a run-on stop ("£200;make that £120", "£120.actually") is the written
    // correction list the older correction reading owns (RT-FIX-17 repair 3); spoken changes follow ". " or ", ".
    if (/(?:;\s*|[.!?])$/u.test(text.slice(Math.max(0, cue.index - 3), cue.index))) continue;
    const after = text.slice(cue.index + cue[0].length, Math.min(sentenceEnd, cue.index + cue[0].length + 200));
    const unsure = /^(?:or|i['’]?ll)/iu.test(cue[0]);
    // #1315 desktop P2-1: "I'll check the measurements" is not about the price; "I'll check my sheet" is.
    if (/^i['’]?ll\s+(?:have\s+to\s+)?check/iu.test(cue[0]) && !/^\W*(?:(?:my|the|on|with)\s+)*(?:price|prices|pricing|figure|figures|sheet|notes|list|book|rates?)\b/iu.test(after)
      && !/\bor\s+(?:was\s+it|is\s+it|maybe|say|more\s+like)\b/iu.test(text.slice(Math.max(sentenceStart, cue.index - 120), cue.index))) continue;
    // A changed price needs a new figure in the same clause; "or was it…" / "I'll check" is unsure on its own.
    // Read once per cue and reused (#1315 LATER: one amounts() scan per cue).
    const afterAmounts = amounts(after.slice(0, 120));
    if (!unsure && !revisedNumber.test(after) && !afterAmounts.length) continue;
    // #1315 desktop r2 P2: "Or maybe Tuesday" is unsure about something else; an "or…" cue needs a figure or a price word.
    if (/^or\b/iu.test(cue[0]) && !revisedNumber.test(after) && !afterAmounts.length && !/\b(?:price|figure|cost|quid|pounds?|grand)\b/iu.test(after)) continue;
    // The new figure follows the cue closely ("Sorry, three hundred and forty", "No sorry, materials one hundred and sixty").
    const firstFigure = Math.min(...[after.search(revisedNumber), afterAmounts[0]?.index ?? -1].filter(at => at >= 0));
    if (!unsure && (after.slice(0, firstFigure).match(/[\p{L}\d'’]+/gu)?.length ?? 0) > 8) continue;
    // "make it watertight for £250" is work; "make it £450" is a price. The new figure must come straight after.
    if (/^make\s+/iu.test(cue[0]) && !/^\s*(?:£|\d|(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b)/iu.test(after)) continue;
    // "the first price should be £275" names its target: the existing correction reading owns it.
    if (/\b(?:first|second|third|fourth|last|previous|earlier|other|both)\b/iu.test(after.slice(0, Math.max(0, after.search(revisedNumber))))) continue;
    // A discount is SQ-ST-04's, and "like I said" repeats the price.
    if (/\b(?:off|percent|per\s+cent|discount|like\s+i\s+said|as\s+i\s+said|same\s+as\s+before)\b|%/iu.test(after)) continue;
    if (newWorkAfterCue.test(after.slice(0, Math.max(0, after.search(revisedNumber))))) continue;
    // Capped around the cue: a run-on note can be one 50,000-character sentence.
    const said = text.slice(Math.max(sentenceStart, cue.index - 400), Math.min(sentenceEnd, cue.index + 400)).trim();
    // Not a price change: a figure for the lot, a total worked out ("that's £475, call it £450"), "same price",
    // or a count or measure ("it's thirty metres, not forty").
    // #1315 desktop r3 P1-3: "Knock the kitchen door down to £90 all in" names its row, so "all in" does not make it the lot.
    // Narrowed (#1315 desktop r4 P2): only a knock-down that names a row ("the kitchen door"), never "it" or "the lot".
    const namedKnock = /^knock\s+(?:the\s+)?(?!(?:it|that|this|them|everything|lot|all)\b)/iu.test(cue[0]) && !/\b(?:lot|everything|altogether|total)\b/iu.test(after);
    if (!namedKnock && /\b(?:lot|everything|all\s+told|all\s+in|total|altogether|whole|same\s+price)\b/iu.test(after)
      || /^(?:(?:i['’]?ll\s+)?round|call\s+it)/iu.test(cue[0]) && /\bthat['’]?s\b/iu.test(text.slice(Math.max(sentenceStart, cue.index - 200), cue.index))
      || /^\W*(?:it['’]?s\s+|that['’]?s\s+)?(?:\d[\d.,]*|(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)(?:[\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?)\s+(?:square\s+|linear\s+)?(?:met(?:re|er)s?|m|feet|foot|doors?|tiles?|units?|windows?|radiators?|sockets?|lengths?|rolls?|bags?|hours?|days?|of\s+them|coats?)\b(?!\s*(?:at|for))/iu.test(after)) continue;
    // "Item two again": the row said as that item; otherwise the priced row said nearest before the cue,
    // as long as its price was said before the cue too (the cue then changes that price).
    const item = /^item\s+([\p{L}\d]+)\s+again$/iu.exec(cue[0])?.[1] ?? (/^going\s+back\s+over\s+it$/iu.test(cue[0]) ? /^\s*,?\s*item\s+([\p{L}\d]+)/iu.exec(after)?.[1] : undefined);
    let index: number | undefined;
    if (item) {
      const label = new RegExp(`\\bitem\\s+${item}\\b`, "iu");
      index = rows.findIndex(line => line.start >= 0 && label.test(text.slice(Math.max(0, line.start - 12), line.start + line.description.length)));
    } else {
      // The row said nearest before the cue (priced or not), whose own price is the last figure before the cue.
      // Rows in source order, found by binary search (linear on long notes).
      let low = 0, high = order.length;
      while (low < high) { const mid = (low + high) >> 1; if (rows[order[mid]!]!.start < cue.index) low = mid + 1; else high = mid; }
      const nearest = low > 0 ? order[low - 1] : undefined;
      if (nearest === undefined) continue;
      index = nearest;
      const near = rows[nearest]!;
      // "Sorry, doors are £75 a door": the change names other work said earlier, not this row.
      const named = stem(after.slice(0, Math.max(0, after.search(revisedNumber))) + " " + (near.start < sentenceStart ? text.slice(Math.max(sentenceStart, cue.index - 200), cue.index) : "") + " " + (/^knock\s+(?:the\s+)?(.+?)\s+down\s+to$/iu.exec(cue[0])?.[1] ?? ""));
      // #1315 desktop P1-1: "Knock the kitchen door down to £90" with a kitchen and a lounge door: the row that says
      // every named word wins over the nearest one; when no row says them all and several say some, nothing is guessed.
      // r2 P1-1: names are resolved before the nearest row's own checks, so an unpriced nearest row does not hide them.
      const earlier = named.length ? order.slice(0, low) : [];
      const vocabulary = named.length ? new Set(earlier.flatMap(at => rowWords(at))) : new Set<string>();
      const saidWords = named.filter(word => vocabulary.has(word));
      // Rounding ("I'll round that down to nineteen hundred") changes the last figure said, never a row named further back.
      if (saidWords.length && !/^(?:(?:i['’]?ll\s+)?round|call\s+it)/iu.test(cue[0])) {
        const full = earlier.filter(at => saidWords.every(word => rowWords(at).includes(word)))
          .sort((a, b) => rows[b]!.start - rows[a]!.start);
        const some = earlier.filter(at => saidWords.some(word => rowWords(at).includes(word)));
        if (full.length) index = full.includes(nearest) ? nearest : full[0]!;
        else if (some.length !== 1 || some[0] !== nearest) continue;
      }
      // The cue must follow the nearest row closely (its own or the next sentence).
      const nearBetween = cue.index - near.start <= 400 ? text.slice(near.start, cue.index) : "";
      if (!nearBetween || pieces(nearBetween) > 2) continue;
      const row = rows[index]!;
      const between = cue.index - row.start <= 600 ? text.slice(row.start, cue.index) : "";
      // The target's price was said before the cue: the last figure in its own words up to the next row (or the cue).
      const following = order[(position.get(index) ?? order.length) + 1];
      const nextStart = following === undefined ? cue.index : Math.min(cue.index, rows[following]!.start);
      const own = text.slice(row.start, Math.min(nextStart, cue.index));
      const lastAmount = amounts(own).at(-1);
      const last = lastAmount?.pence;
      if (row.pence === null || !between || !lastAmount || last === undefined || last === null || (last !== row.pence && last !== row.pence * row.count)) continue;
      if (index === nearest && revisedNumber.test(between.slice(lastAmount.index + lastAmount.text.length))) continue;
    }
    if (index === undefined || index < 0 || rows[index]!.pence === null) continue;
    // A repeat of the same price ("Item one again, that's three fifty for the doors") changes nothing.
    const sayAgain = afterAmounts.filter(amount => !/\bnot\s*$/iu.test(after.slice(0, amount.index))).map(amount => amount.pence);
    const figures = sayAgain.length ? sayAgain : [spokenRunPence(after)];
    const kept = rows[index]!;
    if (figures.every(figure => figure === kept.pence || figure === kept.pence! * kept.count)) continue;
    // The question quotes the row's first price through the change, so the dropped figure stays visible.
    const from = rows[index]!.start;
    const quoted = from >= 0 && from <= sentenceStart && cue.index - from <= 300 ? text.slice(from, sentenceEnd).trim()
      : from >= 0 && from < sentenceStart ? `${text.slice(from, Math.min(from + 150, sentenceStart)).trim()} … ${said}` : said;
    if (!found.some(entry => entry.index === index)) found.push({ index, said: quoted });
  }
  return found;
}
// "nineteen fifty", "three forty", "six hundred and fifteen": the first run of number words as pounds, or undefined.
const unitWord = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
function spokenRunPence(said: string): number | undefined {
  const run = /(?:\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|and|a)\b[\s-]*)+/iu.exec(said)?.[0].trim().replace(/[\s-]+and$/iu, "");
  if (!run) return undefined;
  const whole = spokenPounds(run);
  if (whole !== null && whole !== undefined) return Math.round(Number(whole) * 100);
  const [head, ...tail] = run.toLowerCase().split(/[\s-]+/u);
  const rest = tail.length ? spokenPounds(tail.join(" ")) : null;
  const lead = unitWord.indexOf(head!) + 1 || (/^(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)$/u.test(head!) ? ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"].indexOf(head!) + 10 : 0);
  return lead && rest !== null && rest !== undefined && Number(rest) < 100 ? (lead * 100 + Number(rest)) * 100 : undefined;
}
// #1315 pre-review P1-1: a question is at most 500 characters in both schemas, so the quote is cut first.
export const revisedPriceQuestion = (said: string, description: string) => {
  const named = description.slice(0, 160);
  const room = 500 - `A spoken correction was made: “”. Confirm the price for “${named}”.`.length;
  return `A spoken correction was made: “${said.length > room ? `${said.slice(0, room - 1)}…` : said}”. Confirm the price for “${named}”.`;
};
