// Q134 (planner; plan rev 2 at /mnt/project-files/jobguard-v2/packets/Q134-word-confidence-plan.md): figure words the
// speech service heard with low confidence come in as character spans of the note. Any saved figure whose citation
// overlaps one is opened with one question for its row. Spans can only open figures: they never set or change a figure,
// a description, a row split or a question already there. No spans (absent or empty) leaves the reading untouched.
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";

export type UnsureSpan = { readonly start: number; readonly end: number };
type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const TEEN_TY: Record<string, string> = { thirteen: "thirty", fourteen: "forty", fifteen: "fifty", sixteen: "sixty",
  seventeen: "seventy", eighteen: "eighty", nineteen: "ninety", "13": "30", "14": "40", "15": "50", "16": "60", "17": "70", "18": "80", "19": "90" };
for (const [teen, ty] of Object.entries({ ...TEEN_TY })) TEEN_TY[ty] = teen;

/** Spans inside the note, in order, merged; anything out of bounds or empty is dropped (spans only ever open figures). */
export function cleanUnsureSpans(text: string, spans: readonly UnsureSpan[] | undefined): Span[] {
  if (!spans?.length) return [];
  const kept = spans.filter(span => Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.end > span.start && span.end <= text.length)
    .slice(0, 200).map(span => ({ start: span.start, end: span.end })).sort((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of kept) { const last = merged.at(-1); if (last && span.start <= last.end) last.end = Math.max(last.end, span.end); else merged.push(span); }
  return merged;
}
function hit(spans: Span[], cited: Cited | null | undefined): Span | null {
  const span = cited?.provenance.kind === "extracted" ? cited.provenance.span : undefined;
  if (!span) return null;
  // Binary search for the first unsure span ending after the citation starts.
  let low = 0, high = spans.length;
  while (low < high) { const mid = (low + high) >> 1; if (spans[mid]!.end <= span.start) low = mid + 1; else high = mid; }
  const found = spans[low];
  return found && found.start < span.end ? found : null;
}
const FIGURE = /\d|(?<![\p{L}])(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|dozen|couple|pair)(?![\p{L}])/iu;
/** A count the reader did not cite as the quantity: any unsure figure anywhere in the row's own cited stretch, from the
 * start of its words or price to the end of its price or quantity ("Fit fifteen sockets", "Tile the floor, [12] square
 * metres at £40 per square metre", "so [20] square metres at £85"). A figure inside a row's stretch can always change its
 * money, so it always opens the row (opening is the safe side). */
function countInWords(text: string, spans: Span[], line: { description: Cited; quantity?: Cited | null; unitPricePence: Cited }): Span | null {
  const cited = [line.description, line.unitPricePence, line.quantity].map(item => item?.provenance.kind === "extracted" ? item.provenance.span : undefined).filter((span): span is Span => !!span);
  if (!cited.length) return null;
  const stretch = { start: Math.min(...cited.map(span => span.start)), end: Math.max(...cited.map(span => span.end)) };
  // Every unsure span overlapping the stretch, in order; the first that is a figure word opens the row.
  let low = 0, high = spans.length;
  while (low < high) { const mid = (low + high) >> 1; if (spans[mid]!.end <= stretch.start) low = mid + 1; else high = mid; }
  for (let at = low; at < spans.length && spans[at]!.start < stretch.end; at++) if (FIGURE.test(text.slice(spans[at]!.start, spans[at]!.end))) return spans[at]!;
  return null;
}
const clip = (value: string, max: number) => value.trim().slice(0, max);
/** "Did you say fifteen or fifty for …?" for a teen/ty word; otherwise "Check “…”". Always within the 500-character cap. */
export function unsureQuestion(heard: string, description: string): string {
  // Only a bare teen/ty word or number ("fifty", "15", "£50") gets the either/or wording; anything else ("£150.50") is checked.
  const word = clip(heard, 60), bare = /^£?[\p{L}\d]+$/u.test(word), key = word.toLowerCase().replace(/^£/u, ""), ty = bare ? TEEN_TY[key] : undefined;
  const other = ty && word.startsWith("£") ? `£${ty}` : ty;
  const what = clip(description, 300);
  return other ? `Did you say “${word}” or “${other}” for “${what}”? The recording was unclear, so the figure is not kept.`
    : `Check “${word}” for “${what}”: the recording was unclear, so the figure is not kept.`;
}
const opened = (note: string) => ({ value: null, provenance: { kind: "defaulted" as const, note } });
const NOTE = "Heard unclearly; confirm the figure";

/** Capture reader: opens a row's price (and an unsure quantity) and asks once per row. */
export function openUnsureProposal(text: string, proposal: JobRecordProposal, spans: readonly UnsureSpan[] | undefined): JobRecordProposal {
  const unsure = cleanUnsureSpans(text, spans);
  if (!unsure.length) return proposal;
  const questions = [...proposal.questions];
  const lines = proposal.lines.map(line => {
    const price = hit(unsure, line.unitPricePence), count = hit(unsure, line.quantity) ?? countInWords(text, unsure, line);
    if (!price && !count) return line;
    const heard = price ?? count!;
    questions.push({ question: { value: unsureQuestion(text.slice(heard.start, heard.end), line.description.value), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
    // An unsure quantity opens the price too, so no price x count is ever kept from a misheard count (plan C1).
    return { ...line, unitPricePence: opened(NOTE), quantity: count ? opened(NOTE) : line.quantity } as typeof line;
  });
  const total = proposal.wholeJobPrice && hit(unsure, proposal.wholeJobPrice);
  if (total) questions.push({ question: { value: unsureQuestion(text.slice(total.start, total.end), "the whole job"), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
  const { wholeJobPrice, ...rest } = proposal;
  return { ...rest, ...(wholeJobPrice && !total ? { wholeJobPrice } : {}), lines, questions } as JobRecordProposal;
}

/** Reader A: the same for lines, room prices and the whole-job price. */
export function openUnsureUnderstanding<T extends JobUnderstanding>(text: string, understanding: T, spans: readonly UnsureSpan[] | undefined): T {
  const unsure = cleanUnsureSpans(text, spans);
  if (!unsure.length) return understanding;
  const questions = [...understanding.questions];
  const ask = (item: (typeof questions)[number]) => { if (questions.length < 200) questions.push(item); };
  const lines = understanding.lines.map((line, lineIndex) => {
    const price = hit(unsure, line.unitPricePence), count = hit(unsure, line.quantity) ?? countInWords(text, unsure, line);
    if (!price && !count) return line;
    const heard = price ?? count!;
    ask({ text: unsureQuestion(text.slice(heard.start, heard.end), line.description.value), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened(NOTE), quantity: count ? opened(NOTE) : line.quantity };
  });
  const areaPrices = understanding.areaPrices.filter(price => {
    const heard = hit(unsure, price);
    if (heard) ask({ text: unsureQuestion(text.slice(heard.start, heard.end), understanding.areas.find(area => area.key === price.areaKey)?.name.value ?? "this room"), areaKey: price.areaKey });
    return !heard;
  });
  const total = understanding.wholeJobPrice && hit(unsure, understanding.wholeJobPrice);
  if (total) ask({ text: unsureQuestion(text.slice(total.start, total.end), "the whole job") });
  return { ...understanding, lines, areaPrices, wholeJobPrice: total ? null : understanding.wholeJobPrice, questions };
}
