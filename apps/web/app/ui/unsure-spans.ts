// Q134: figure words the hosted speech service heard with low confidence arrive as character spans of each clip's
// text. They follow the words into the "Words to review" box and through every edit there, so that on "Use these words"
// each span still covers exactly the characters it was heard as. Any edit that touches a span drops it (the builder has
// looked at that word); an edit before a span moves it. Losing a span only means no question is asked (today's
// behaviour), so whenever the text a span belongs to is not known exactly, the span is dropped, never guessed.
export type UnsureSpan = { start: number; end: number };
export const MAX_UNSURE_SPANS = 200;

/** Spans from the speech answer, kept only when they are whole, in bounds, in order and do not overlap. */
export function cleanClipSpans(text: string, value: unknown): UnsureSpan[] {
  if (!Array.isArray(value)) return [];
  const kept: UnsureSpan[] = [];
  for (const item of value.slice(0, MAX_UNSURE_SPANS)) {
    const { start, end } = (item ?? {}) as { start?: unknown; end?: unknown };
    if (!Number.isInteger(start) || !Number.isInteger(end)) return [];
    const span = { start: start as number, end: end as number };
    if (span.start < 0 || span.end <= span.start || span.end > text.length || (kept.length && span.start < kept.at(-1)!.end)) return [];
    kept.push(span);
  }
  return kept;
}

/** The same join as the take's `spoken()` (each part trimmed, empties dropped, missed parts shown as a marker), with
 * each part's spans moved to where that part lands. A part whose spans don't fit its trimmed words loses them. */
export function joinParts(parts: readonly ({ text: string; spans: readonly UnsureSpan[] } | null)[], missed: string): { text: string; spans: UnsureSpan[] } {
  let text = "";
  const spans: UnsureSpan[] = [];
  for (const part of parts) {
    const raw = part === null ? missed : part.text, words = raw.trim();
    if (!words) continue;
    const at = text ? text.length + 1 : 0, lead = raw.length - raw.trimStart().length;
    text = text ? `${text} ${words}` : words;
    for (const span of part?.spans ?? []) {
      const start = span.start - lead, end = span.end - lead;
      if (start >= 0 && end <= words.length && end > start) spans.push({ start: at + start, end: at + end });
    }
  }
  return { text, spans: spans.slice(0, MAX_UNSURE_SPANS) };
}

/** `${old}${old ? " " : ""}${added}`.trim(), as the review box appends, with both sides' spans placed in the result. */
export function appendText(old: string, oldSpans: readonly UnsureSpan[], added: string, addedSpans: readonly UnsureSpan[]): { text: string; spans: UnsureSpan[] } {
  const joined = `${old}${old ? " " : ""}${added}`, lead = joined.length - joined.trimStart().length, text = joined.trim();
  const shift = (old ? old.length + 1 : 0) - lead;
  const spans = [...oldSpans.map(span => ({ start: span.start - lead, end: span.end - lead })), ...addedSpans.map(span => ({ start: span.start + shift, end: span.end + shift }))]
    .filter(span => span.start >= 0 && span.end <= text.length && span.end > span.start);
  return { text, spans: spans.slice(0, MAX_UNSURE_SPANS) };
}

/** Moves spans through one edit of the box (old text -> new text), found as the common start and common end. */
export function editSpans(before: string, after: string, spans: readonly UnsureSpan[]): UnsureSpan[] {
  if (before === after) return [...spans];
  let prefix = 0;
  const most = Math.min(before.length, after.length);
  while (prefix < most && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (suffix < most - prefix && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) suffix++;
  const changedEnd = before.length - suffix, delta = after.length - before.length;
  const kept: UnsureSpan[] = [];
  for (const span of spans) {
    // A span's own characters are untouched on either side of the change, so it still covers the word it was heard as.
    if (span.end <= prefix) kept.push(span);
    else if (span.start >= changedEnd) kept.push({ start: span.start + delta, end: span.end + delta });
  }
  return kept;
}

/** Spans by the exact text they belong to: a text the box shows that was never recorded here has none. */
export class SpanBook {
  private readonly byText = new Map<string, UnsureSpan[]>();
  get(text: string): UnsureSpan[] { return this.byText.get(text) ?? []; }
  set(text: string, spans: readonly UnsureSpan[]): void {
    this.byText.delete(text);
    if (spans.length) this.byText.set(text, [...spans]);
    while (this.byText.size > 16) this.byText.delete(this.byText.keys().next().value!);
  }
  clear(): void { this.byText.clear(); }
}
