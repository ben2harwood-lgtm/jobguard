// CW-20: a reading age for the builder app's own words. Scores the headings, buttons and help lines of a screen with
// the Flesch-Kincaid grade, read as an age (grade + 5), the way UK plain-English guides do. The limit is 9: a screen a
// nine-year-old could read. Trade and legal terms a builder uses every day ("plasterboard", "VAT") are left out of the
// score through tools/v2/reading-age-allow.json, one reason each; everything else counts.
//
// Pure functions only: tools/reading-age.test.mjs checks them in the checks job, and
// tools/v2/reading-age.browser.test.mjs scores the rendered screens on the seeded stack.

/** The highest reading age a key screen may score. */
export const READING_AGE_LIMIT = 9;

const WORD = /[A-Za-z]+(?:['’][A-Za-z]+)*/gu;

/** Syllables in one English word, by vowel groups with the usual silent-e and -ed/-es corrections. Never below 1. */
export function syllables(word) {
  let w = word.toLowerCase().replace(/['’].*$/u, "").replace(/[^a-z]/gu, "");
  if (!w) return 0;
  if (w.length <= 3) return 1;
  // Silent endings: "make", "makes", "saved" (but not "table", "needed", "boxes", "prices").
  if (/(?:[td]ed|(?:s|x|z|ch|sh|c|g)es)$/u.test(w)) w = w.slice(0, -2) + "i";
  else w = w.replace(/(?:[^laeiouy]es|[^laeiouy]ed|[^laeiouy]e)$/u, match => match.slice(0, 1));
  w = w.replace(/^y/u, "");
  const groups = w.match(/[aeiouy]+/gu)?.length ?? 0;
  return Math.max(1, groups);
}

/** Splits shown text items into sentences: each item is at least one, and a full stop, ! or ? inside one starts another. */
export function sentences(items) {
  return items.flatMap(item => String(item).split(/(?<=[.!?])\s+/u)).map(text => text.trim()).filter(text => /[A-Za-z]/u.test(text));
}

/**
 * Scores shown text items. `allow` is the list of words left out of the score (lower case).
 * Returns the reading age (rounded to one decimal) and the long words that pushed it up, most syllables first.
 */
export function readingAge(items, allow = []) {
  const skip = new Set(allow.map(word => word.toLowerCase()));
  const lines = sentences(items);
  let words = 0;
  let total = 0;
  const hard = new Map();
  // Only lines with a scored word count. A line made wholly of left-out words would otherwise shorten the average line.
  let scored = 0;
  for (const line of lines) {
    const before = words;
    for (const [word] of line.matchAll(WORD)) {
      if (skip.has(word.toLowerCase().replace(/’/gu, "'").replace(/'s$/u, ""))) continue;
      const count = syllables(word);
      words += 1;
      total += count;
      if (count >= 3) hard.set(word.toLowerCase(), count);
    }
    if (words > before) scored += 1;
  }
  if (words === 0) return { age: 0, words: 0, sentences: 0, hardWords: [] };
  const grade = 0.39 * (words / scored) + 11.8 * (total / words) - 15.59;
  const age = Math.round(Math.max(5, grade + 5) * 10) / 10;
  const hardWords = [...hard].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([word]) => word);
  return { age, words, sentences: scored, hardWords };
}

/** Checks the allow-list file's shape: every entry is one lower-case word with a reason, listed once. */
export function allowListProblems(entries) {
  const problems = [];
  const seen = new Set();
  for (const entry of entries) {
    if (typeof entry?.word !== "string" || !/^[a-z]+(?:'[a-z]+)?$/u.test(entry.word)) problems.push(`not one lower-case word: ${JSON.stringify(entry?.word)}`);
    if (typeof entry?.reason !== "string" || entry.reason.trim().length < 10) problems.push(`no reason for ${entry?.word}`);
    if (seen.has(entry?.word)) problems.push(`listed twice: ${entry.word}`);
    seen.add(entry?.word);
  }
  return problems;
}

/**
 * The ceilings a rewrite of the baseline records from today's scores. A ceiling may only be lowered or dropped: a screen
 * that reads above its recorded ceiling, or over the limit with none, stops the rewrite.
 */
export function nextCeilings(recorded, measured) {
  const over = Object.entries(measured).filter(([, age]) => age > READING_AGE_LIMIT);
  const worse = over.filter(([name, age]) => age > (recorded[name] ?? READING_AGE_LIMIT));
  if (worse.length) throw new Error(`Not rewriting the ceilings, these screens read worse: ${worse.map(([name, age]) => `${name} at ${age}`).join(", ")}`);
  return Object.fromEntries(over.map(([name, age]) => [name, Math.ceil(age * 2) / 2]));
}
