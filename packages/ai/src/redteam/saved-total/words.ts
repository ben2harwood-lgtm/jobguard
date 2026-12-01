// SQ-1000: spoken-money helpers for the saved-total corpus. Pure functions, no reader imports, so the
// expected values never come from the code under test.

const ones = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function below100(n: number, hyphen: boolean): string {
  if (n < 20) return ones[n]!;
  const unit = n % 10;
  return unit === 0 ? tens[Math.floor(n / 10)]! : `${tens[Math.floor(n / 10)]}${hyphen ? "-" : " "}${ones[unit]}`;
}

/** British words: 1250 -> "one thousand two hundred and fifty". `and` false gives the American form. */
export function words(n: number, options: { and?: boolean; hyphen?: boolean; a?: boolean } = {}): string {
  const and = options.and ?? true, hyphen = options.hyphen ?? false;
  if (!Number.isInteger(n) || n < 0 || n > 999_999) throw new Error(`words: ${n} out of range`);
  if (n < 100) return below100(n, hyphen);
  const parts: string[] = [];
  const thousands = Math.floor(n / 1000), rest = n % 1000;
  if (thousands) parts.push(`${thousands === 1 && options.a ? "a" : words(thousands, { and, hyphen })} thousand`);
  const hundreds = Math.floor(rest / 100), small = rest % 100;
  if (hundreds) parts.push(`${hundreds === 1 && options.a && !thousands ? "a" : ones[hundreds]} hundred`);
  if (small) parts.push(`${and && (thousands || hundreds) ? "and " : ""}${below100(small, hyphen)}`);
  return parts.join(" ");
}

/** "twelve hundred and fifty" for 1100..9999 that are not whole thousands; null otherwise. */
export function hundredsForm(n: number): string | null {
  if (n < 1100 || n > 9999 || n % 1000 === 0 || Math.floor(n / 100) % 10 === 0) return null;
  const hundreds = Math.floor(n / 100), small = n % 100;
  return `${below100(hundreds, false)} hundred${small ? ` and ${below100(small, false)}` : ""}`;
}

/** The colloquial "two fifty" / "twelve fifty" / "one twenty five" form; null when it does not apply. */
export function colloquial(n: number): string | null {
  const head = Math.floor(n / 100), tail = n % 100;
  if (n < 110 || n > 9999 || tail < 10 || head > 99) return null;
  return `${below100(head, false)} ${below100(tail, false)}`;
}

export const grouped = (n: number) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ",");

/** Seeded PRNG (mulberry32) so every generated case is the same on every machine. */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    chance: (p: number) => next() < p,
  };
}
