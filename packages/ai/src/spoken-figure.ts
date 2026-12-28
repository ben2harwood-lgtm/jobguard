// SQ-AIREAD: a strict reader for the few words a model cites as a price or a count.
// It reads one figure or nothing. Any word it does not know, a second number, a range or a fraction
// other than "and a half" before grand/thousand gives null, so a cited figure the code cannot read
// exactly is never saved. It never scans a whole note: callers pass the cited words only.

const UNIT: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const CURRENCY = /^(?:pounds?|quid|nicker)$/u;
const MAX_WORDS = 16;

/** 1-99 from the start of `w` at `i`: [value, next index] or null. */
function small(w: readonly string[], i: number): [number, number] | null {
  const a = w[i];
  if (a === undefined) return null;
  if (TENS[a] !== undefined) {
    const u = UNIT[w[i + 1] ?? ""];
    return u !== undefined && u <= 9 ? [TENS[a]! + u, i + 2] : [TENS[a]!, i + 1];
  }
  if (UNIT[a] !== undefined) return [UNIT[a]!, i + 1];
  return null;
}

/** 1-999 said the long way ("two hundred and eighty", "a hundred", "twelve hundred", "forty five"). */
function belowThousand(w: readonly string[], i: number): [number, number] | null {
  let at = i, value: number;
  if ((w[at] === "a" || w[at] === "one") && w[at + 1] === "hundred") { value = 100; at += 2; }
  else {
    const s = small(w, at);
    if (!s) return null;
    value = s[0]; at = s[1];
    if (w[at] !== "hundred") return [value, at];
    value *= 100; at += 1;
  }
  // after "hundred": optional "and" + 1-99
  const k = w[at] === "and" ? at + 1 : at;
  const tail = small(w, k);
  if (tail) return [value + tail[0], tail[1]];
  return w[at] === "and" ? null : [value, at];
}

function wordsValue(w: readonly string[]): number | null {
  if (!w.length) return null;
  if (w.length === 2 && w[0] === "a" && w[1] === "ton") return 100;
  if (w.length === 2 && w[0] === "a" && (w[1] === "grand" || w[1] === "thousand")) return 1000;
  // "three and a half grand"
  if (w.length >= 5 && w.at(-4) === "and" && w.at(-3) === "a" && w.at(-2) === "half" && (w.at(-1) === "grand" || w.at(-1) === "thousand")) {
    const lead = belowThousand(w, 0);
    return lead && lead[1] === w.length - 4 ? lead[0] * 1000 + 500 : null;
  }
  // "<n> thousand|grand [and] [<m>]"
  const thousandAt = w.findIndex(x => x === "thousand" || x === "grand");
  if (thousandAt >= 0) {
    if (w.slice(thousandAt + 1).some(x => x === "thousand" || x === "grand")) return null;
    let lead: number;
    if (thousandAt === 1 && w[0] === "a") lead = 1;
    else { const r = belowThousand(w, 0); if (!r || r[1] !== thousandAt) return null; lead = r[0]; }
    let rest = w.slice(thousandAt + 1);
    if (!rest.length) return lead * 1000;
    if (rest[0] === "and") rest = rest.slice(1);
    // SQ-18: scale words never nest: "two thousand and forty five hundred" is not one figure.
    const r = belowThousand(rest, 0);
    return r && r[1] === rest.length && r[0] < 1000 ? lead * 1000 + r[0] : null;
  }
  const long = belowThousand(w, 0);
  if (long && long[1] === w.length) return long[0];
  // Pairs said for hundreds: "six fifty", "two forty", "nine ninety nine", "two ten", "one oh five".
  const first = UNIT[w[0]!];
  if (first !== undefined && first <= 19 && w.length >= 2) {
    if ((w[1] === "oh" || w[1] === "o") && w.length === 3 && UNIT[w[2]!] !== undefined && UNIT[w[2]!]! <= 9) return first * 100 + UNIT[w[2]!]!;
    const rest = small(w, 1);
    if (rest && rest[1] === w.length && (TENS[w[1]!] !== undefined || UNIT[w[1]!]! >= 10)) return first * 100 + rest[0];
  }
  return null;
}

function tokens(words: string): string[] | null {
  const cleaned = words.toLowerCase().replace(/[’']/gu, "'").replace(/^[\s,.;:!?"“”()-]+|[\s,.;:!?"“”()-]+$/gu, "").replace(/-/gu, " ");
  if (!cleaned || cleaned.length > 120) return null;
  const parts = cleaned.replace(/£\s*/gu, "£ ").split(/\s+/u).filter(Boolean);
  return parts.length > MAX_WORDS ? null : parts;
}

/** Whole pence for one cited price ("£1,150", "two hundred and eighty quid", "six fifty", "1.5k"), else null. */
export function spokenFigurePence(words: string): number | null {
  const parts = tokens(words);
  if (!parts) return null;
  let w = parts.filter(x => x !== "£");
  if (parts.filter(x => x === "£").length > 1) return null;
  if (w.length && CURRENCY.test(w.at(-1)!)) w = w.slice(0, -1);
  if (!w.length || w.some(x => CURRENCY.test(x))) return null;
  // Digits, with an optional multiplier: "1,150", "275.50", "3k", "1.5 grand", "2 thousand", "12 hundred".
  const digits = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(k)?$/u.exec(w[0]!);
  if (digits) {
    const whole = Number(digits[1]!.replace(/,/gu, ""));
    const pence = digits[2] ? Number(digits[2].padEnd(2, "0")) : 0;
    let mult = digits[3] ? 1000 : 1;
    const rest = w.slice(1);
    if (rest.length === 1 && (rest[0] === "grand" || rest[0] === "thousand" || rest[0] === "k") && mult === 1) mult = 1000;
    else if (rest.length === 1 && rest[0] === "hundred" && mult === 1 && !digits[2]) mult = 100;
    else if (rest.length) return null;
    if (mult > 1 && digits[2] && mult !== 1000) return null;
    const value = Math.round((whole * 100 + pence) * mult);
    return Number.isSafeInteger(value) && value > 0 && value <= 100_000_000 ? value : null;
  }
  if (w.some(x => /\d/u.test(x))) return null;
  const pounds = wordsValue(w);
  return pounds !== null && pounds > 0 ? pounds * 100 : null;
}

/** One cited count or size ("seven", "14.5", "twelve", "8.5 metres squared", "three days"), else null. */
export function spokenCount(words: string): number | null {
  const parts = tokens(words);
  if (!parts) return null;
  // The number comes first; anything after it must be plain unit words with no other number.
  const isNumberWord = (x: string) => UNIT[x] !== undefined || TENS[x] !== undefined || x === "hundred" || x === "and" || x === "a" || x === "half";
  let end = 0;
  while (end < parts.length && (isNumberWord(parts[end]!) || /^\d/u.test(parts[end]!))) end++;
  const head = parts.slice(0, end), tail = parts.slice(end);
  if (!head.length || tail.some(x => /\d/u.test(x) || UNIT[x] !== undefined || TENS[x] !== undefined)) return null;
  if (head.length === 1 && /^\d+(?:\.\d{1,2})?$/u.test(head[0]!)) { const v = Number(head[0]); return v > 0 && v <= 10_000 ? v : null; }
  if (head.some(x => /\d/u.test(x))) return null;
  let half = 0, w = head;
  if (w.length >= 4 && w.slice(-3).join(" ") === "and a half") { half = 0.5; w = w.slice(0, -3); }
  if (w[0] === "a") return null;
  const r = belowThousand(w, 0);
  if (!r || r[1] !== w.length) return null;
  return r[0] + half;
}

/** Where `words` appear in `note` (case and spacing ignored), every occurrence, as UTF-16 spans. */
export function findSaid(note: string, words: string): { start: number; end: number }[] {
  const trimmed = words.trim();
  if (trimmed.length < 1 || trimmed.length > 300) return [];
  const pattern = trimmed.split(/\s+/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/['’]/gu, "['’]")).join("\\s+");
  const found: { start: number; end: number }[] = [];
  for (const match of note.matchAll(new RegExp(pattern, "giu"))) {
    // Whole words only: the cited words must not start or end inside a longer word or number.
    const before = note[match.index - 1] ?? " ", after = note[match.index + match[0].length] ?? " ";
    if (/[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(trimmed[0]!)) continue;
    if (/[\p{L}\p{N}]/u.test(after) && /[\p{L}\p{N}]/u.test(trimmed.at(-1)!)) continue;
    found.push({ start: match.index, end: match.index + match[0].length });
    if (found.length > 50) break;
  }
  return found;
}

/**
 * The part of a cited span that reads as exactly `want`: the longest run of whole words inside `span` for which
 * `read` gives `want` ("260 quid a day" -> "260 quid"), or null. It only narrows what the model cited; it never
 * looks outside it, so the figure is still the note's own words.
 */
export function narrowSaid(note: string, span: { start: number; end: number }, read: (words: string) => number | null, want: number): { start: number; end: number } | null {
  const words = [...note.slice(span.start, span.end).matchAll(/\S+/gu)].slice(0, 60).map(m => ({ start: span.start + m.index, end: span.start + m.index + m[0].length }));
  let best: { start: number; end: number } | null = null;
  for (let i = 0; i < words.length; i++) {
    for (let j = i; j < words.length && j - i < MAX_WORDS; j++) {
      const candidate = { start: words[i]!.start, end: words[j]!.end };
      if ((!best || candidate.end - candidate.start > best.end - best.start) && read(note.slice(candidate.start, candidate.end)) === want) best = candidate;
    }
  }
  if (!best) return null;
  // Trailing punctuation stays out of the span ("£180," cites "£180").
  let end = best.end;
  while (end > best.start && /[,.;:!?)"”]/u.test(note[end - 1]!)) end--;
  return { start: best.start, end };
}
