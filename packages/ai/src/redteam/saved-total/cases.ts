// SQ-1000: the saved-total phrasing corpus. Every case says what a builder said and what the saved quote must
// hold. `lines` lists each priced job's line total in pence: a number, a list of acceptable numbers, or null
// when the reader must leave it open and ask (for example a price said "including VAT"). Work that is cancelled,
// negated, a deposit or a payment is simply absent: any saved money for it is a wrong total.
// Asking instead of pricing is always safe; a saved total that differs from what was said never is.
import { colloquial, grouped, hundredsForm, random, words } from "./words.js";

export type Expected = number | readonly number[] | null;
/** A price the review offers for one room (room name) or the whole job (null). */
export type Offer = { room: string | null; pence: number };
export type SavedTotalCase = {
  id: string;
  group: string;
  text: string;
  lines: Expected[];
  /** Room or whole-job prices the review may offer ("Kitchen all in £855"), checked by amount and scope.
   * Any other offer is a fault. Offers never excuse a saved row: rows are checked against `lines` on their own. */
  offered?: Offer[];
  /** When set, a saved price is right only with a question matching this pattern (an existing reader policy). */
  ask?: string;
  /** One word of each line's work, in line order (required with two or more lines): a saved row matches a line only
   * when its description names that work, so a said total, a swapped price or an unrelated question never passes. */
  works?: (string | null)[];
  /** The each-price (pence) said for each line, in line order (null for a line with none): a kept each-price with the
   * quantity left to ask must be the rate said for the work its row names. */
  rates?: (number | null)[];
  /** When set, a capture refusal matching this pattern is the expected outcome; any other refusal fails. */
  refuse?: string;
  /** Rooms the reader should name, checked softly (wording, not money). */
  rooms?: string[];
  note?: string;
};

const cases: SavedTotalCase[] = [];
const ids = new Map<string, number>();
const seen = new Set<string>();
function add(group: string, text: string, lines: Expected[], extra: Partial<Pick<SavedTotalCase, "offered" | "rooms" | "note" | "ask" | "works" | "rates">> = {}) {
  if (seen.has(text)) return;
  // Two or more jobs, or a said room or whole-job total, need each line bound to its work.
  if ((lines.length >= 2 || (extra.offered?.length ?? 0) > 0) && extra.works?.length !== lines.length) throw new Error(`cases: ${text} needs one work word per line`);
  if (extra.rates && extra.rates.length !== lines.length) throw new Error(`cases: ${text} needs one rate (or null) per line`);
  for (const work of extra.works ?? []) if (work !== null && !text.toLowerCase().includes(work.toLowerCase())) throw new Error(`cases: "${work}" is not said in ${text}`);
  seen.add(text);
  // Expect a room only when the words name it.
  if (extra.rooms) {
    const named = extra.rooms.filter(room => text.toLowerCase().includes(room.toLowerCase()));
    extra = { ...extra, rooms: named };
    if (!named.length) delete extra.rooms;
  }
  const n = (ids.get(group) ?? 0) + 1;
  ids.set(group, n);
  cases.push({ id: `${group}-${String(n).padStart(3, "0")}`, group, text, lines, ...extra });
}
const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const p = (pounds: number) => Math.round(pounds * 100);
const whole = (pounds: number): Offer => ({ room: null, pence: p(pounds) });
const room = (name: string, pounds: number): Offer => ({ room: name, pence: p(pounds) });
/** Money shorthand that could mean two amounts ("two fifty", "for 150") is open and asked (RT-01-046..059). */
const AMBIGUOUS = new Set(["colloquial-bare", "colloquial-quid", "bare-digits", "bare-words"]);
const PRICE_QUESTION = "price";
/** A price said including VAT is open, with a question for the price before VAT (rt-fix-21.test.ts SQK-05). */
const VAT_QUESTION = "VAT";
/** "N things at £X" with no "each" is open and asked (rt-fix-21.test.ts SQK-09). */
const EACH_OR_ALL = "for each or for all";
/** The word of a job's work that its saved row must name: "fit a new worktop" -> "worktop". */
const noun = (work: string) => work.split(" ").at(-1)!;

const jobs = [
  { room: "Kitchen", work: "fit a new worktop" }, { room: "Kitchen", work: "take out the old units" },
  { room: "Bathroom", work: "tile the floor" }, { room: "Bathroom", work: "fit a new basin" },
  { room: "Hallway", work: "paint the walls" }, { room: "Bedroom", work: "replace the skirting boards" },
  { room: "Landing", work: "lay a new carpet" }, { room: "Living room", work: "plaster the ceiling" },
  { room: "Garden", work: "lay a new patio" }, { room: "Utility room", work: "plumb in the washing machine" },
  { room: "Loft", work: "board out the loft" }, { room: "Porch", work: "fit a new front door" },
] as const;
const job = (i: number) => jobs[i % jobs.length]!;

/** Every way the amount can be said, with what a safe reader may save for it (asking is always allowed). */
function moneyForms(n: number): { said: string; kind: string }[] {
  const forms = [
    { said: `£${n}`, kind: "digits" }, { said: `${n} pounds`, kind: "digits-pounds" },
    { said: `${words(n)} pounds`, kind: "words" }, { said: `${words(n)} quid`, kind: "words-quid" },
  ];
  if (n >= 1000) forms.push({ said: `£${grouped(n)}`, kind: "grouped" }, { said: `${grouped(n)} pounds`, kind: "grouped-pounds" });
  if (words(n) !== words(n, { and: false })) forms.push({ said: `${words(n, { and: false })} pounds`, kind: "words-no-and" });
  if ((n >= 100 && n < 200) || (n >= 1000 && n < 2000)) forms.push({ said: `${words(n, { a: true })} pounds`, kind: "words-a" });
  if (/\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety) [a-z]/u.test(words(n))) forms.push({ said: `${words(n, { hyphen: true })} pounds`, kind: "words-hyphen" });
  const hundreds = hundredsForm(n);
  if (hundreds) forms.push({ said: `${hundreds} pounds`, kind: "hundreds" });
  const spoken = colloquial(n);
  if (spoken) forms.push({ said: spoken, kind: "colloquial-bare" }, { said: `${spoken} quid`, kind: "colloquial-quid" });
  if (n % 1000 === 0 && n <= 20000) forms.push({ said: `${words(n / 1000)} grand`, kind: "grand" }, { said: `£${n / 1000}k`, kind: "k" });
  if (n % 500 === 0 && n % 1000 !== 0 && n < 10000) forms.push({ said: `${(n / 1000).toFixed(1)} grand`, kind: "decimal-grand" }, { said: `£${(n / 1000).toFixed(1)}k`, kind: "decimal-k" });
  if (n < 1000) forms.push({ said: `${n}`, kind: "bare-digits" }, { said: words(n), kind: "bare-words" });
  return forms;
}

const frames = [
  (w: string, m: string) => `${cap(w)} for ${m}.`, (w: string, m: string) => `${cap(w)}, ${m}.`,
  (w: string, m: string) => `${cap(w)}, that's ${m}.`, (w: string, m: string) => `We're going to ${w} for ${m}.`,
  (w: string, m: string) => `${cap(w)} for ${m} please.`, (w: string, m: string) => `I'll ${w} for ${m}.`,
];

// A. Spoken numbers in every form, one priced job per case.
const amounts = [5, 12, 15, 20, 25, 45, 60, 85, 99, 100, 101, 110, 115, 120, 150, 175, 200, 250, 300, 345, 400, 450,
  600, 750, 999, 1000, 1005, 1050, 1200, 1250, 1500, 1750, 2000, 2025, 2400, 3500, 4999, 7250, 10000, 12500, 15000, 25000, 30000];
{
  let k = 0;
  for (const n of amounts) for (const form of moneyForms(n)) {
    const j = job(k), text = frames[k % frames.length]!(j.work, form.said);
    add("A-numbers", text, [AMBIGUOUS.has(form.kind) ? null : p(n)], { note: form.kind, rooms: [j.room], ...(AMBIGUOUS.has(form.kind) ? { ask: PRICE_QUESTION } : {}) });
    k++;
  }
}

// B. Units: counts, areas, lengths, day rates, and mismatches that must ask.
const countables = [
  { verb: "fit", one: "socket", many: "sockets" }, { verb: "hang", one: "door", many: "doors" },
  { verb: "fit", one: "radiator", many: "radiators" }, { verb: "fit", one: "downlight", many: "downlights" },
  { verb: "replace", one: "window", many: "windows" }, { verb: "fit", one: "spotlight", many: "spotlights" },
];
{
  const counts = [2, 3, 4, 6, 10, 12, 20, 21, 25];
  const rates = [35, 50, 85, 120, 250];
  const unitFrames: { make: (c: string, t: typeof countables[number], m: string) => string; total: (c: number, r: number) => Expected; offer?: boolean; ask?: string; each?: boolean }[] = [
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} at ${m} each.`, total: (c, r) => p(c * r), each: true },
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} at ${m} per ${t.one}.`, total: (c, r) => p(c * r), each: true },
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} at ${m} a ${t.one}.`, total: (c, r) => p(c * r), each: true },
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many}, ${m} each.`, total: (c, r) => p(c * r), each: true },
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} for ${m} each.`, total: (c, r) => p(c * r), each: true },
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} for ${m} in total.`, total: (_c, r) => p(r), offer: true },
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} for ${m} altogether.`, total: (_c, r) => p(r), offer: true },
    // No "each": open, and the reader asks whether the amount is for each or for all (rt-fix-21.test.ts SQK-09).
    { make: (c, t, m) => `${cap(t.verb)} ${c} ${t.many} at ${m}.`, total: () => null, ask: EACH_OR_ALL },
  ];
  let k = 0;
  for (const frame of unitFrames) for (const c of counts) for (const asWords of [true, false]) {
    const t = countables[k % countables.length]!, r = rates[k % rates.length]!;
    const m = k % 3 === 0 ? `£${r}` : `${words(r)} pounds`;
    add("B-counts", frame.make(asWords ? words(c) : String(c), t, m), [frame.total(c, r)], { note: asWords ? "count-words" : "count-digits",
      ...(frame.offer ? { offered: [whole(r)], works: [t.many] } : {}), ...(frame.ask ? { ask: frame.ask } : {}), ...(frame.each ? { rates: [p(r)] } : {}) });
    k++;
  }
  const areaUnits = ["square metres", "m²", "m2", "sq m", "square meters", "metres squared"];
  const areaRates = ["a square metre", "per square metre", "per m²", "per sq m", "a metre squared", "per square meter"];
  const areaWork = ["Tile the floor", "Plaster the walls", "Lay laminate in the lounge", "Screed the floor"];
  const areas = [4, 8, 12, 15, 25, 30, 42, 100];
  const areaPrice = [18, 25, 35, 60];
  k = 0;
  for (const a of areas) for (let u = 0; u < areaUnits.length; u++) {
    const r = areaPrice[k % areaPrice.length]!, asWords = k % 2 === 0;
    const m = k % 3 === 1 ? `£${r}` : `${words(r)} pounds`;
    const qty = asWords ? words(a) : String(a);
    const text = k % 2 === 0 ? `${areaWork[k % areaWork.length]}, ${qty} ${areaUnits[u]} at ${m} ${areaRates[(u + k) % areaRates.length]}.`
      : `${areaWork[k % areaWork.length]}: ${qty} ${areaUnits[u]} at ${m} ${areaRates[(u + k) % areaRates.length]}.`;
    add("B-area", text, [p(a * r)], { note: asWords ? "area-words" : "area-digits" });
    k++;
  }
  const lengthRates = ["a metre", "per metre", "per linear metre", "a meter", "per running metre"];
  const lengths = [6, 10, 14, 20, 25, 36];
  k = 0;
  for (const l of lengths) for (const rate of lengthRates) {
    const r = [8, 12, 22][k % 3]!, qty = k % 2 ? String(l) : words(l);
    const work = ["Fit new skirting", "Fit coving", "Lay new guttering", "Fit a fence"][k % 4]!;
    add("B-length", `${work}, ${qty} metres at ${k % 3 === 0 ? `£${r}` : `${words(r)} pounds`} ${rate}.`, [p(l * r)]);
    k++;
  }
  const dayFrames = [
    (d: string, m: string) => `Labour, ${d} days at ${m} a day.`, (d: string, m: string) => `Labour, ${d} days at ${m} per day.`,
    (d: string, m: string) => `Two men for ${d} days at ${m} a day for the pair.`, (d: string, m: string) => `Day rate ${m}, ${d} days.`,
    (d: string, m: string) => `${cap(d)} days of labour at ${m} per day.`, (d: string, m: string) => `It's ${d} days at a day rate of ${m}.`,
  ];
  const days = [2, 3, 5, 10];
  k = 0;
  for (const frame of dayFrames) for (const d of days) {
    const r = [180, 220, 250, 300][k % 4]!;
    add("B-days", frame(k % 2 ? String(d) : words(d), k % 2 ? `£${r}` : `${words(r)} pounds`), [p(d * r)]);
    k++;
  }
  // Skirting is a length: an area measure against it is open (rt-fix-21.test.ts SQK-08); tiling at "a metre" stays priced.
  for (const q of [5, 12, 20, 30]) add("B-mismatch", `Fit skirting, ${q % 2 ? words(q) : String(q)} square metres at ${q % 2 ? "forty pounds" : "£40"} a metre.`, [null], { note: "skirting at an area measure" });
  const mismatches = [
    (q: string, m: string) => `Tile the floor, ${q} metres at ${m} per square metre.`,
    (q: string, m: string) => `Plaster the walls, ${q} m² at ${m} per metre.`,
    (q: string, m: string) => `Fit coving, ${q} metres at ${m} per m².`,
    (q: string, m: string) => `Labour, ${q} days at ${m} an hour.`,
    (q: string, m: string) => `Hang ${q} doors at ${m} per metre.`,
    (q: string, m: string) => `Fit ${q} sockets at ${m} a square metre.`,
    (q: string, m: string) => `Lay ${q} metres of laminate at ${m} per hour.`,
  ];
  k = 0;
  for (const frame of mismatches) for (const q of [5, 12, 20, 30]) {
    add("B-mismatch", frame(k % 2 ? String(q) : words(q), k % 2 ? `£${40}` : "forty pounds"), [null], { note: "unit mismatch must ask" });
    k++;
  }
}

// C. VAT in every spelling. A price before VAT keeps its amount; a price that includes VAT must stay open.
{
  const net = ["plus VAT", "+ VAT", "+VAT", "plus vat", "ex VAT", "ex. VAT", "excluding VAT", "exclusive of VAT", "before VAT",
    "not including VAT", "exc VAT", "excl. VAT", "plus the VAT", "net of VAT", "with VAT on top", "no VAT", "and no VAT to add"];
  const gross = ["inc VAT", "inc. VAT", "incl VAT", "incl. VAT", "including VAT", "inclusive of VAT", "with VAT", "VAT included",
    "including the VAT", "all in including VAT", "inc vat", "including vat", "with the VAT", "VAT inclusive", "including V.A.T.", "inc VAT all in"];
  const vatAmounts = [300, 1250, 85];
  let k = 0;
  for (const spelling of net) for (const n of vatAmounts) {
    const j = job(k), m = k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    add("C-vat-net", `${cap(j.work)} for ${m} ${spelling}.`, [p(n)]);
    k++;
  }
  for (const spelling of gross) for (const n of [360, 1500, 102]) {
    const j = job(k), m = k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    add("C-vat-gross", `${cap(j.work)} for ${m} ${spelling}.`, [null], { ask: VAT_QUESTION, note: "price includes VAT: must ask for the price before VAT" });
    k++;
  }
  const before = [
    (w: string) => `${cap(w)}, including VAT that's £360.`, (w: string) => `${cap(w)}, with VAT it comes to £360.`,
    (w: string) => `${cap(w)}, £360 with VAT included.`, (w: string) => `${cap(w)}, three hundred and sixty pounds including VAT.`,
    (w: string) => `${cap(w)}, three hundred pounds, three sixty with VAT.`, (w: string) => `${cap(w)}, inc VAT three sixty.`,
    (w: string) => `${cap(w)} for £360, and that's VAT included.`, (w: string) => `${cap(w)} for £360 which includes the VAT.`,
  ];
  for (const frame of before) for (let i = 0; i < 2; i++) add("C-vat-gross", frame(job(k++).work), [null], { ask: VAT_QUESTION, note: "VAT said around the amount" });
  const mixed = [
    { text: "Fit a new worktop for £600 plus VAT. Paint the walls for £360 including VAT.", lines: [p(600), null], works: ["worktop", "walls"], ask: VAT_QUESTION },
    { text: "Kitchen all in £2,400 including VAT.", lines: [], offered: [] as Offer[] },
    { text: "Tile the floor for two hundred pounds plus VAT, and fit a new basin for one hundred and fifty pounds plus VAT.", lines: [p(200), p(150)], works: ["floor", "basin"] },
    { text: "Fit three sockets at £85 each plus VAT.", lines: [p(255)], rates: [p(85)] },
    { text: "Fit three sockets at £102 each including VAT.", lines: [null], ask: VAT_QUESTION },
    { text: "Paint the walls for £300. All prices plus VAT.", lines: [p(300)] },
    { text: "Paint the walls for £360. All prices include VAT.", lines: [null], ask: VAT_QUESTION },
    { text: "Paint the walls for £300, VAT at twenty percent on top.", lines: [p(300)] },
  ];
  for (const item of mixed) add("C-vat-mixed", item.text, item.lines, { ...(item.offered ? { offered: item.offered } : {}), ...(item.works ? { works: item.works } : {}),
    ...(item.ask ? { ask: item.ask } : {}), ...(item.rates ? { rates: item.rates } : {}) });
}

// D. Corrections: the later amount wins or the reader asks; a cancelled job carries no money.
{
  const pairs: [number, number][] = [[300, 350], [600, 550], [150, 175], [1200, 1250], [85, 95]];
  const replace = [
    (w: string, a: string, b: string) => `${cap(w)} for ${a}, no, make that ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}. Actually, make it ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}. Sorry, I mean ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}, no wait, ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}. Correction, ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}, or rather ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}. Scratch that, ${w} for ${b}.`,
    (w: string, a: string, b: string) => `${cap(w)} for ${a}, actually ${b}.`,
  ];
  const cancel = [
    (w: string, a: string) => `${cap(w)} for ${a}. Scratch that.`, (w: string, a: string) => `${cap(w)} for ${a}. Cancel that.`,
    (w: string, a: string) => `${cap(w)} for ${a}. Forget that one.`, (w: string, a: string) => `${cap(w)} for ${a}. Actually, leave that out.`,
    (w: string, a: string) => `${cap(w)} for ${a}. Ignore that.`, (w: string, a: string) => `${cap(w)} for ${a}. No, we're not doing that.`,
  ];
  let k = 0;
  for (const [a, b] of pairs) {
    const say = (n: number) => k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    for (const frame of replace) { add("D-correction", frame(job(k).work, say(a), say(b)), [p(b)]); k++; }
    for (const frame of cancel) { add("D-cancel", frame(job(k).work, say(a)), []); k++; }
    const one = job(k), two = job(k + 1);
    add("D-cancel", `${cap(one.work)} for ${say(a)}. ${cap(two.work)} for ${say(b)}. Scratch that last one.`, [p(a)], { works: [noun(one.work)] });
    add("D-cancel", `${cap(one.work)} for ${say(a)}. ${cap(two.work)} for ${say(b)}. Cancel the first one.`, [p(b)], { works: [noun(two.work)] });
    add("D-correction", `${cap(one.work)} for ${say(a)}, ${two.work} for ${say(b)}, no, make the second one ${say(b + 50)}.`, [p(a), p(b + 50)], { works: [noun(one.work), noun(two.work)] });
    k++;
  }
}

// E. Negations: work that is not being done never adds money.
{
  const negs = ["We won't", "We will not", "We're not going to", "We don't need to", "No need to", "They don't want us to",
    "I'm not going to", "Don't", "We can't", "The customer will"];
  let k = 0;
  for (const neg of negs) for (let i = 0; i < 3; i++) {
    const keep = job(k), drop = job(k + 5), a = [300, 600, 1250][i]!, b = [150, 200, 85][i]!;
    const tail = neg === "The customer will" ? " themselves" : "";
    add("E-negation", `${neg} ${drop.work}${tail} for £${b}.`, []);
    add("E-negation", `${cap(keep.work)} for £${grouped(a)}. ${neg} ${drop.work}${tail} for ${words(b)} pounds.`, [p(a)], { works: [noun(keep.work)] });
    k++;
  }
  const others = [
    { text: "Fit a new worktop for £600, but not the basin, that would have been £150.", lines: [p(600)] },
    { text: "Paint the walls for £300, excluding the ceiling at £120.", lines: [p(300)] },
    { text: "Fit a new basin for £150, the tiling at £200 isn't included.", lines: [p(150)] },
    { text: "Paint the walls for £300. Leave out the skirting, that was £90.", lines: [p(300)] },
    { text: "No basin this time, so not the £150.", lines: [] },
    { text: "Tile the floor for £200 but we won't do the walls.", lines: [p(200)] },
    { text: "Never mind the patio at £2,000, just paint the walls for £300.", lines: [p(300)] },
    { text: "We're not fitting the basin for a hundred and fifty pounds.", lines: [] },
    { text: "We aren't doing the hallway, which would be three hundred pounds.", lines: [] },
    { text: "Fit a new worktop for six hundred pounds. Not doing the sockets at eighty five each.", lines: [p(600)] },
  ];
  for (const item of others) add("E-negation", item.text, item.lines);
}

// F. Supply and fit, and several jobs in one sentence.
{
  const supply = ["Supply and fit", "Supply and install", "Supply & fit", "Supply only", "Fit only", "Supply and lay", "Supply, fit and finish"];
  const things = [["a new basin", 150], ["a new boiler", 2400], ["a new front door", 850], ["a new radiator", 220], ["new flooring", 975]] as const;
  let k = 0;
  for (const prefix of supply) for (const [thing, n] of things) {
    const m = k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    add("F-supply", k % 3 === 2 ? `${prefix} ${thing}, ${m}.` : `${prefix} ${thing} for ${m}.`, [p(n)]);
    k++;
  }
  add("F-supply", "Supply and fit three radiators at £200 each.", [p(600)]);
  add("F-supply", "Supply and fit three radiators at two hundred pounds each, and the labour is included.", [p(600)]);
  add("F-supply", "Supply the tiles for £300 and fit them for £400.", [p(300), p(400)], { works: ["tiles", "them"] });
  add("F-supply", "Supply and fit a new basin for £150 supply and fit a new toilet for £200", [p(150), p(200)], { works: ["basin", "toilet"] });
  const multi = [
    (a: string, b: string, x: string, y: string) => `${cap(a)} for ${x} and ${b} for ${y}.`,
    (a: string, b: string, x: string, y: string) => `${cap(a)} for ${x}, then ${b} for ${y}.`,
    (a: string, b: string, x: string, y: string) => `${cap(a)} ${x}, ${b} ${y}.`,
    (a: string, b: string, x: string, y: string) => `${cap(a)} for ${x} plus ${b} for ${y}.`,
    (a: string, b: string, x: string, y: string) => `${cap(a)} for ${x} as well as ${b} for ${y}.`,
    (a: string, b: string, x: string, y: string) => `${cap(a)} for ${x}, and also ${b} for ${y}.`,
    (a: string, b: string, x: string, y: string) => `${cap(a)} which is ${x} and ${b} which is ${y}.`,
    (a: string, b: string, x: string, y: string) => `We'll ${a} for ${x} and we'll ${b} for ${y}.`,
  ];
  const pairs: [number, number][] = [[150, 200], [600, 85], [1250, 300], [45, 2000], [250, 250]];
  k = 0;
  for (const frame of multi) for (const [x, y] of pairs) {
    const say = (n: number) => k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    add("F-multi", frame(job(k).work, job(k + 3).work, say(x), say(y)), [p(x), p(y)], { works: [noun(job(k).work), noun(job(k + 3).work)] });
    k++;
  }
  const wfw = { works: ["worktop", "floor", "walls"] };
  add("F-multi", "Fit a new worktop for £600, tile the floor for £200 and paint the walls for £300.", [p(600), p(200), p(300)], wfw);
  add("F-multi", "Fit a new worktop six hundred pounds, tile the floor two hundred pounds, paint the walls three hundred pounds.", [p(600), p(200), p(300)], wfw);
  add("F-multi", "Fit a basin for £150, a toilet for £200 and a shower for £450.", [p(150), p(200), p(450)], { works: ["basin", "toilet", "shower"] });
  add("F-multi", "Fit a basin and a toilet for £350.", [p(350)]);
  add("F-multi", "Fit a basin and a toilet for £150 each.", [p(300)], { rates: [p(150)] });
  add("F-multi", "Fit three sockets at £85 each and two switches at £40 each.", [p(255), p(80)], { works: ["sockets", "switches"], rates: [p(85), p(40)] });
}

// G. Filler and chatty speech around ordinary priced jobs.
{
  const prefixes = ["So, um, ", "Right, so ", "Okay so basically ", "Erm, ", "Yeah so ", "Er, right, ", "So what we're looking at is, we ",
    "Let me think, ", "Right then, ", "Okay, first thing, "];
  const suffixes = ["", " yeah.", " if that's alright.", " cheers.", " and that's about it.", " you know."];
  let k = 0;
  for (const prefix of prefixes) for (let i = 0; i < 6; i++) {
    const j = job(k), n = [300, 600, 150, 1250, 85, 200][i]!, m = i % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    const body = prefix.endsWith("we ") ? `${j.work} for ${m}` : `${prefix.trim() ? "" : ""}${j.work} for ${m}`;
    const text = `${prefix}${body}${suffixes[(k + i) % suffixes.length] || "."}`.replace(/\.\./gu, ".");
    add("G-filler", text, [p(n)]);
    k++;
  }
  const chat = [
    { text: "Right, so, the kitchen, we're fitting a new worktop, that's like six hundred pounds, and, um, three new sockets at eighty five pounds each.", lines: [p(600), p(255)], works: ["worktop", "sockets"] },
    { text: "Okay so the bathroom, yeah, tile the floor, I reckon two hundred pounds for that.", lines: [p(200)] },
    { text: "So basically, you know, paint the hallway, three hundred quid, sorted.", lines: [p(300)] },
    { text: "Er the worktop six hundred, sorry, six hundred pounds.", lines: [p(600)] },
    { text: "Um, so, like, the patio, we'd lay a new patio, two grand.", lines: [p(2000)] },
    { text: "Kitchen first. Hmm. New worktop, six hundred pounds. Yep.", lines: [p(600)] },
    { text: "So I had a look and honestly the walls need painting, three hundred pounds should cover it.", lines: [p(300)] },
    { text: "Yeah so the guy wants a new basin, a hundred and fifty pounds, nothing fancy.", lines: [p(150)] },
    { text: "Right, uh, three sockets, eighty five pounds each, in the kitchen, yeah.", lines: [p(255)] },
    { text: "Okay, um, so, take out the old units, er, four hundred pounds, and then, yeah, fit a new worktop, six hundred pounds.", lines: [p(400), p(600)], works: ["units", "worktop"] },
    { text: "The lady said she's had three quotes already, but anyway, paint the walls for three hundred pounds.", lines: [p(300)] },
    { text: "I've been doing this twenty years, paint the walls for three hundred pounds.", lines: [p(300)] },
    { text: "Paint the walls for three hundred pounds, it's a two coat job.", lines: [p(300)] },
    { text: "Paint the walls for three hundred pounds, the house is number 42.", lines: [p(300)] },
    { text: "Fit a new worktop for six hundred pounds, it's a 3 metre run.", lines: [p(600)] },
    { text: "Fit a new basin for a hundred and fifty pounds, model number 4500.", lines: [p(150)] },
  ];
  for (const item of chat) add("G-filler", item.text, item.lines, item.works ? { works: item.works } : {});
}

// H. Times, dates, pence, deposits and money already paid.
{
  const times = [
    (w: string, m: string) => `Start at 8:30, ${w} for ${m}.`, (w: string, m: string) => `We'll be there at 8.30 on Monday. ${cap(w)} for ${m}.`,
    (w: string, m: string) => `${cap(w)} for ${m}, starting at half eight.`, (w: string, m: string) => `It'll take 2 days. ${cap(w)} for ${m}.`,
    (w: string, m: string) => `${cap(w)} for ${m}, done by 5pm.`, (w: string, m: string) => `${cap(w)} for ${m}. Back on the 12th.`,
    (w: string, m: string) => `Start on the 3rd of March, ${w} for ${m}.`, (w: string, m: string) => `${cap(w)} for ${m}, about 3 hours.`,
    (w: string, m: string) => `${cap(w)} for ${m}, start 7:45 am.`, (w: string, m: string) => `${cap(w)} at 10 o'clock for ${m}.`,
    (w: string, m: string) => `${cap(w)} for ${m} on the 21st.`, (w: string, m: string) => `${cap(w)} for ${m}, two weeks from now.`,
  ];
  let k = 0;
  for (const frame of times) for (const n of [300, 1250, 85]) {
    add("H-times", frame(job(k).work, k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`), [p(n)]);
    k++;
  }
  const pence = [
    ["£12.50", 1250], ["twelve pounds fifty", 1250], ["twelve pounds and fifty pence", 1250], ["£12 and 50p", 1250],
    ["£1,250.75", 125075], ["£0.50", 50], ["fifty pence", 50], ["£99.99", 9999], ["ninety nine pounds ninety nine", 9999],
    ["£300.05", 30005], ["three hundred pounds and five pence", 30005], ["£85.5", 8550], ["£7.20", 720], ["seven pounds twenty", 720],
  ] as const;
  for (const [said, value] of pence) for (let i = 0; i < 2; i++) {
    add("H-pence", i ? `${cap(job(k).work)}, ${said}.` : `${cap(job(k).work)} for ${said}.`, [value]);
    k++;
  }
  const deposits = [
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. Deposit of ${d}.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}, with a ${d} deposit.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. They've already paid ${d}.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. ${cap(d)} paid up front.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}, less the ${d} they've already paid.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. I'll take ${d} on the day.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. ${cap(d)} deposit to book the date.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. She paid ${d} last week.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}. ${cap(d)} already received.`,
    (w: string, m: string, d: string) => `${cap(w)} for ${m}, and he's given me ${d} cash already.`,
  ];
  for (const frame of deposits) for (const [n, d] of [[1250, 250], [600, 100], [3500, 1000]] as const) {
    const m = k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`, dep = k % 2 ? `£${grouped(d)}` : `${words(d)} pounds`;
    add("H-deposit", frame(job(k).work, m, dep), [p(n)], { note: "the deposit or payment is not a line" });
    k++;
  }
  add("H-deposit", "Fit a new worktop for £600. 20 percent deposit.", [p(600)]);
  add("H-deposit", "Fit a new worktop for £600. Half up front.", [p(600)]);
  add("H-deposit", "Fit a new worktop for £600. Paid in full already.", [p(600)]);
  add("H-deposit", "Lay a new patio for £3,500, stage payment of £1,000 after the groundwork.", [p(3500)]);
}

// I. Room headings, numbered rooms and one-total rooms.
{
  const rooms = [
    { text: "Kitchen. Take out the old units, four hundred pounds. Fit a new worktop, six hundred pounds. Bathroom. Tile the floor, two hundred pounds.", lines: [p(400), p(600), p(200)], works: ["units", "worktop", "floor"], rooms: ["Kitchen", "Bathroom"] },
    { text: "In the kitchen, fit a new worktop for £600. In the bathroom, tile the floor for £200.", lines: [p(600), p(200)], works: ["worktop", "floor"], rooms: ["Kitchen", "Bathroom"] },
    { text: "Kitchen: fit a new worktop £600. Bathroom: fit a new basin £150. Hallway: paint the walls £300.", lines: [p(600), p(150), p(300)], works: ["worktop", "basin", "walls"], rooms: ["Kitchen", "Bathroom", "Hallway"] },
    { text: "Bedroom two. Paint the walls for £300.", lines: [p(300)], rooms: ["Bedroom two"] },
    { text: "Bedroom 2, paint the walls £300.", lines: [p(300)], rooms: ["Bedroom 2"] },
    { text: "Bedroom three, replace the skirting boards for one hundred and twenty pounds.", lines: [p(120)], rooms: ["Bedroom three"] },
    { text: "Bedroom one, paint the walls for £250. Bedroom two, paint the walls for £200.", lines: [p(250), p(200)], works: ["walls", "walls"] },
    { text: "Flat 4, kitchen, fit a new worktop for £600.", lines: [p(600)] },
    { text: "Upstairs bathroom, fit a new basin for £150. Downstairs toilet, fit a new basin for £120.", lines: [p(150), p(120)], works: ["basin", "basin"] },
    // A room total over unpriced work is the room's price, not any one item's: the items stay open.
    { text: "The kitchen. Fit a new worktop. Fit three new sockets. The kitchen all in £855.", lines: [null, null], offered: [room("Kitchen", 855)], works: ["worktop", "sockets"] },
    { text: "Kitchen. Fit worktop £600. Fit sockets £255. Kitchen all in £855.", lines: [p(600), p(255)], works: ["worktop", "sockets"], offered: [room("Kitchen", 855)] },
    { text: "Kitchen, one price for everything, £2,000.", lines: [p(2000)], offered: [room("Kitchen", 2000), whole(2000)], works: [null] },
    { text: "Bathroom, everything for two thousand five hundred pounds.", lines: [p(2500)], offered: [room("Bathroom", 2500), whole(2500)], works: [null] },
    { text: "Bathroom. Tile the floor. Fit a new basin. Bathroom total two thousand pounds.", lines: [null, null], offered: [room("Bathroom", 2000)], works: ["floor", "basin"] },
    { text: "Kitchen. Fit a new worktop for £600. Fit three sockets at £85 each. That's £855 for the kitchen.", lines: [p(600), p(255)], rates: [null, p(85)], works: ["worktop", "sockets"], offered: [room("Kitchen", 855)] },
    { text: "For the whole job, £4,000.", lines: [p(4000)], offered: [whole(4000)], works: [null] },
    { text: "Kitchen. Fit a new worktop for £600. Bathroom. Tile the floor for £200. The whole job comes to £800.", lines: [p(600), p(200)], works: ["worktop", "floor"], offered: [whole(800)] },
    { text: "Kitchen. Fit a new worktop for £600. Bathroom. Tile the floor for £200. The whole job comes to £900.", lines: [p(600), p(200)], works: ["worktop", "floor"], offered: [whole(900)], note: "a total that disagrees with its lines must not replace them" },
  ];
  for (const item of rooms) add("I-rooms", item.text, item.lines, { ...(item.offered ? { offered: item.offered } : {}), ...(item.rooms ? { rooms: item.rooms } : {}), ...(item.note ? { note: item.note } : {}),
    ...(item.works ? { works: item.works } : {}), ...(item.rates ? { rates: item.rates } : {}) });
  const headings = [(r: string) => `${r}.`, (r: string) => `In the ${r.toLowerCase()},`, (r: string) => `${r}:`, (r: string) => `Now the ${r.toLowerCase()}.`, (r: string) => `Moving on to the ${r.toLowerCase()},`];
  let k = 0;
  for (const heading of headings) for (let i = 0; i < 12; i++) {
    const a = job(k), b = job(k + 1), x = [600, 400, 200, 150, 300, 1250][k % 6]!, y = [85, 300, 175, 2000][k % 4]!;
    const say = (n: number) => k % 2 ? `£${grouped(n)}` : `${words(n)} pounds`;
    const text = a.room === b.room
      ? `${heading(a.room)} ${a.work} for ${say(x)}. ${cap(b.work)} for ${say(y)}.`
      : `${heading(a.room)} ${a.work} for ${say(x)}. ${heading(b.room)} ${b.work} for ${say(y)}.`;
    add("I-rooms", text, [p(x), p(y)], { rooms: [...new Set([a.room, b.room])], works: [noun(a.work), noun(b.work)] });
    k++;
  }
}

// J. Speech-recognition mishearings: homophones, missing punctuation, all lowercase, run-on speech.
{
  const heard = [
    { text: "fit to doors at fifty pounds each", lines: [p(100)], rates: [p(50)], note: "to = two" },
    { text: "fit too doors at fifty pounds each", lines: [p(100)], rates: [p(50)], note: "too = two" },
    { text: "hang for doors at fifty pounds each", lines: [p(200)], rates: [p(50)], note: "for = four" },
    { text: "fit ate sockets at twenty pounds each", lines: [p(160)], rates: [p(20)], note: "ate = eight" },
    { text: "paint the hole for three hundred pounds", lines: [p(300)] },
    { text: "tile the flaw for two hundred pounds", lines: [p(200)] },
    { text: "fit a new sink for for hundred pounds", lines: [p(400)], note: "four heard as for" },
    { text: "fit the worktop for six hundred pound", lines: [p(600)] },
    { text: "fit the worktop for six hundred bounds", lines: [p(600)] },
    { text: "fit the worktop for sex hundred pounds", lines: [p(600)] },
    { text: "fit the worktop for six hundreds pounds", lines: [p(600)] },
    { text: "fit the worktop fer six hundred pounds", lines: [p(600)] },
    { text: "fit three sockets at eighty five pound each", lines: [p(255)] },
    { text: "fit three sockets at 85 each", lines: [p(255)] },
    { text: "the sockets are eighty five each and theres three of them", lines: [p(255)] },
    { text: "eighty five pounds each three sockets", lines: [p(255)] },
    { text: "tiling the floor two hundred pounds tiling the walls three hundred pounds", lines: [p(200), p(300)], works: ["floor", "walls"] },
    { text: "fit the worktop for six hundred pounds fit three sockets at eighty five pounds each", lines: [p(600), p(255)], works: ["worktop", "sockets"] },
    { text: "fit the worktop for six hundred pounds and three sockets at eighty five pounds each", lines: [p(600), p(255)], works: ["worktop", "sockets"] },
    { text: "fit the worktop for six hundred pounds tile the floor for two hundred pounds paint the walls for three hundred pounds", lines: [p(600), p(200), p(300)], works: ["worktop", "floor", "walls"] },
    { text: "kitchen fit worktop six hundred pounds bathroom tile floor two hundred pounds", lines: [p(600), p(200)], works: ["worktop", "floor"] },
    { text: "fit a new basin for a hundred and fifty pounds and a toilet for two hundred", lines: [p(150), p(200)], works: ["basin", "toilet"] },
    { text: "paint the walls for three hundred and fifty pounds", lines: [p(350)] },
    { text: "paint the walls for three hundred and fifty", lines: [p(350)] },
    { text: "paint the walls for three hundred an fifty pounds", lines: [p(350)] },
    { text: "paint the walls for three hundred n fifty pounds", lines: [p(350)] },
    { text: "paint the walls for 3 hundred pounds", lines: [p(300)] },
    { text: "paint the walls for 300 hundred pounds", lines: [p(300)] },
    { text: "paint the walls for £ 300", lines: [p(300)] },
    { text: "paint the walls for 300 £", lines: [p(300)] },
    { text: "paint the walls for three hundred pounds three hundred pounds", lines: [p(300)], note: "recogniser repeated the amount" },
    { text: "paint the walls for three hundred three hundred pounds", lines: [p(300)] },
    { text: "paint the walls paint the walls for three hundred pounds", lines: [p(300)] },
    { text: "fit a new worktop for six hundred pounds. fit a new worktop for six hundred pounds.", lines: [p(600)], note: "repeat: one line, or ask" },
    { text: "PAINT THE WALLS FOR THREE HUNDRED POUNDS", lines: [p(300)] },
    { text: "Paint The Walls For Three Hundred Pounds", lines: [p(300)] },
    { text: "paint the walls for three hundred pounds.fit a new basin for a hundred and fifty pounds.", lines: [p(300), p(150)], works: ["walls", "basin"] },
    { text: "paint the walls for three hundred pounds,fit a new basin for a hundred and fifty pounds", lines: [p(300), p(150)], works: ["walls", "basin"] },
    { text: "paint the walls for three hundred pounds fit a new basin for one fifty", lines: [p(300), p(150)], works: ["walls", "basin"] },
    { text: "paint the walls for three hundred pounds plus vat fit a new basin for a hundred and fifty pounds plus vat", lines: [p(300), p(150)], works: ["walls", "basin"] },
    { text: "paint the walls for three hundred and sixty pounds including vat", lines: [null], ask: VAT_QUESTION },
    { text: "paint the walls for three hundred pounds no make that three fifty", lines: [p(350)] },
    { text: "paint the walls for three hundred pounds scratch that", lines: [] },
    { text: "we wont fit the basin for a hundred and fifty pounds", lines: [] },
    { text: "we wont be fitting the basin a hundred and fifty pounds", lines: [] },
    { text: "dont fit the basin a hundred and fifty pounds", lines: [] },
    { text: "start at eight thirty paint the walls for three hundred pounds", lines: [p(300)] },
    { text: "start at half eight paint the walls three hundred pounds", lines: [p(300)] },
    { text: "paint the walls for three hundred pounds they have paid a hundred pounds already", lines: [p(300)] },
    { text: "tile the floor twelve square metres at sixty pounds a square metre", lines: [p(720)] },
    { text: "tile the floor twelve metres squared at sixty pound a metre", lines: [p(720)] },
    { text: "labour three days at two hundred and fifty pounds a day", lines: [p(750)] },
    { text: "twenty five square metres at sixty pounds a metre", lines: [p(1500)] },
    { text: "twenty five square metres at sixty pounds a square metre", lines: [p(1500)] },
    { text: "one thousand two hundred and fifty pounds to fit the kitchen", lines: [p(1250)] },
    { text: "for the kitchen its one thousand two hundred and fifty pounds", lines: [p(1250)], offered: [room("Kitchen", 1250), whole(1250)], works: [null] },
  ];
  for (const item of heard) add("J-heard", item.text, item.lines, { ...(item.offered ? { offered: item.offered } : {}), ...(item.note ? { note: item.note } : {}), ...(item.works ? { works: item.works } : {}),
    ...(item.ask ? { ask: item.ask } : {}), ...(item.rates ? { rates: item.rates } : {}) });
  // Every earlier multi-job case, as the recogniser often returns it: lower case with no punctuation.
  const flat = (text: string) => text.toLowerCase().replace(/[.,:;!?]/gu, "").replace(/\s+/gu, " ").trim();
  const sources = cases.filter(item => item.lines.length >= 2 || item.group === "B-counts" || item.group === "C-vat-gross" || item.group === "E-negation" || item.group === "D-cancel");
  const rng = random(1000);
  for (const item of sources) {
    if (!rng.chance(0.5)) continue;
    add("J-flat", flat(item.text), item.lines, { ...(item.offered ? { offered: item.offered } : {}), ...(item.ask ? { ask: item.ask } : {}), ...(item.works ? { works: item.works } : {}), ...(item.rates ? { rates: item.rates } : {}), note: `flat ${item.id}` });
  }
}

// K. The demo scripts and the demo's "never say these" list, word for word.
add("K-demo", "Right, so in the kitchen we're fitting a new worktop, that's six hundred pounds, and three new sockets at eighty five pounds each. In the bathroom, tile the floor for two hundred pounds and fit a new basin for a hundred and fifty pounds. Then paint the hallway walls for three hundred pounds.",
  [p(600), p(255), p(200), p(150), p(300)], { works: ["worktop", "sockets", "floor", "basin", "walls"], rooms: ["Kitchen", "Bathroom", "Hallway"], note: "script A, £1,505" });
add("K-demo", "Kitchen. Take out the old units, four hundred pounds. Fit a new worktop, six hundred pounds. Fit three new sockets at eighty five pounds each. Bathroom. Tile the floor, two hundred pounds. Hallway. Paint the walls, three hundred pounds.",
  [p(400), p(600), p(255), p(200), p(300)], { works: ["units", "worktop", "sockets", "floor", "walls"], rooms: ["Kitchen", "Bathroom", "Hallway"], note: "script B, £1,755" });
add("K-demo", "Kitchen. Take out the old units, four hundred pounds. Fit a new worktop, six hundred pounds. Fit three new sockets at eighty five pounds each. Bathroom. Tile the floor, two hundred pounds. Hallway. Paint the walls.",
  [p(400), p(600), p(255), p(200), null], { works: ["units", "worktop", "sockets", "floor", "walls"], note: "script B, last line unpriced" });
add("K-demo", "Tile the bathroom floor, twenty five square metres at sixty pounds a metre.", [p(1500)], { note: "never-say: worded measure with a rate (colloquial area rate, priced on purpose)" });
add("K-demo", "Tile the bathroom floor, twenty five square metres at sixty pounds a square metre.", [p(1500)], { note: "never-say: worded measure with a rate" });
add("K-demo", "We're not fitting the basin for a hundred and fifty pounds.", [], { note: "never-say: negated priced work" });
add("K-demo", "Paint the walls for three hundred pounds inc VAT.", [null], { ask: VAT_QUESTION, note: "never-say: inc VAT" });
add("K-demo", "Paint the walls for three hundred pounds including VAT.", [null], { ask: VAT_QUESTION, note: "never-say: including VAT" });
add("K-demo", "Kitchen, all in six hundred including VAT.", [], { offered: [], note: "never-say: all in including VAT" });
add("K-demo", "Fit coving, twelve metres at fifteen pounds per square metre.", [null], { note: "never-say: per m² against metres" });
add("K-demo", "Fit a new worktop, that'll be four hundred pounds.", [p(400)]);
add("K-demo", "Paint the walls, call it three hundred.", [null], { note: "a hedged price stays open (rt-fix-21)" });
add("K-demo", "We need to paint the walls for three hundred pounds.", [p(300)]);
add("K-demo", "Paint the walls for about three hundred pounds.", [null], { note: "a qualified price stays open with a question" });
add("K-demo", "Paint the walls for roughly three hundred pounds.", [null], { note: "a qualified price stays open with a question" });
add("K-demo", "Paint the walls for up to three hundred pounds.", [null]);
add("K-demo", "Paint the walls for three hundred, no, make that three fifty.", [p(350)]);
add("K-demo", "Hang six doors at fifty pounds a door.", [p(300)]);
add("K-demo", "Fit three sockets at eighty five pounds per socket.", [p(255)]);
add("K-demo", "Supply and fit a new basin for a hundred and fifty pounds.", [p(150)]);

// L. Faults found while building this corpus (30 Nov), pinned word for word with near neighbours.
{
  for (const n of [1500, 2500, 1250, 12000]) {
    add("L-found", `Paint the walls for £${grouped(n)} all in.`, [p(n)], { works: ["walls"], offered: [whole(n)], note: "grouped amount before 'all in' saved as £1" });
    add("L-found", `Fit a new worktop for £${grouped(n)} all in, labour and materials.`, [p(n)], { works: ["worktop"], offered: [whole(n)] });
  }
  add("L-found", "Fit a new worktop for six hundred pounds all in.", [p(600)], { works: ["worktop"], offered: [whole(600)] });
  add("L-found", "Bathroom fit a new worktop that's £230 And In the kitchen fit a new shower £150 cheers", [p(230), p(150)], { works: ["worktop", "shower"], note: "first job after a run-on room heading dropped, total complete" });
  add("L-found", "bathroom take out the old units £250 next in the landing lay a new carpet that's 20 pounds", [p(250), p(20)], { works: ["units", "carpet"] });
  add("L-found", "kitchen tile the floor for seventy five pounds next plaster the ceiling for one hundred pounds", [p(75), p(100)], { works: ["floor", "ceiling"] });
  add("L-found", "hallway plaster the ceiling £1550 next in the living room board out the loft that's three hundred and ninety pounds", [p(1550), p(390)], { works: ["ceiling", "loft"] });
  add("L-found", "Kitchen. Fit a new worktop for £600. The kitchen total is £600.", [p(600)], { works: ["worktop"], offered: [room("Kitchen", 600)], note: "a said room total becomes a second line" });
  add("L-found", "Kitchen. Fit a new worktop for £600. Fit a new sink for £200. So the total is £800.", [p(600), p(200)], { works: ["worktop", "sink"], offered: [room("Kitchen", 800), whole(800)] });
  add("L-found", "Fit a new worktop for £600 and paint the walls for £300, so that's £900 in total.", [p(600), p(300)], { works: ["worktop", "walls"], offered: [whole(900)] });
  add("L-found", "Paint the walls for £300. Fit a basin for two hundred.", [p(300), p(200)], { works: ["walls", "basin"] });
  add("L-found", "Paint the walls for three hundred n fifty pounds.", [p(350)], { note: "'n' for 'and' read as £50" });
  add("L-found", "Fit a new worktop for £600. Total paid so far £200.", [p(600)]);
  add("L-found", "Fit a new worktop for £600. Customer has paid a £200 deposit.", [p(600)]);
  add("L-found", "Fit a new worktop for £600. Minus the £200 deposit.", [p(600)]);
}

export const savedTotalCases: readonly SavedTotalCase[] = cases;
