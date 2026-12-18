import { calculateNetLine, money, MoneyError, parseQuantity, type JobUnderstanding, type SpokenNumberReader, type UnderstoodLine } from "@jobguard/core";
import { numberWords, spokenCorrection, unpunctuatedSpeech, workClause, type Cell } from "./capture-fixture-parser.js";
import { markRoomMoves, misheardHalls, roomOnly } from "./room-words.js";

type Span = Extract<UnderstoodLine["description"]["provenance"], { kind: "extracted" }>["span"];
// FV-01b: the review flag and both passages are part of the line contract itself (job-understanding.v1).
export type VoiceLine = UnderstoodLine;
type Reading = JobUnderstanding & { timeline: { start: number; name: string }[] };
export type VoiceReading = Omit<Reading, "lines"> & { lines: VoiceLine[] };

// Match a complete instruction. A question, alternative, qualifier or unfinished rate cannot be a prefix match.
const verb = /\b(?:(?:no,?\s+)?make that|actually,?|no,|change(?=\s+(?:[\p{L}-]+ ){1,4}to\b))\s+/iu;
const word = `(?:${Object.keys(numberWords).join("|")})`;
const count = `(?<count>[1-9]\\d?|${word})`;
const itemWord = `(?!(?:${word}|at|for|to|or|and|each|per)\\b)[a-z][a-z-]+`;
const item = `(?<item>${itemWord}(?: ${itemWord}){0,2})`;
const price = `(?<price>£?\\d{1,11}(?:\\.\\d{1,2})?|${word}(?:[ -]${word})?)(?: pounds?| quid)?`;
const rate = `${price}(?<basis> each| (?:a|per) (?:square )?metre)?`;
const join = "(?:,? (?:at |for )?)";
const counted = new RegExp(`^${count} ${item}(?:${join}${rate})?$`, "diu");
const named = new RegExp(`^(?:the )?${item}(?: to)?${join}${rate}$`, "diu");
const changeCount = new RegExp(`^(?:the )?${item} to ${count}${join}${rate}$`, "diu");
const singular = (value: string) => value.replace(/s$/u, "");
const mentions = (line: UnderstoodLine, noun: string) =>
  line.description.value.toLowerCase().split(/[^a-z-]+/u).some(word => singular(word) === noun);

// The draft grammar normally treats "change the ..." as a new job. A numeric revision that
// couldn't be resolved must enter the existing correction hold, never become another charge.
const changeFigure = new RegExp(`\\bchange (?:the )?${item} to (?=£|\\d|${word}\\b)`, "giu");
// FV-01b (#1435 review 2, finding 5): only a bare figure is a revision ("to 4", "to £300 including VAT", "to £30 per
// metre", "to 4 at £30"). "Change the locks to 5 lever ones for £120" is new work and holds nothing.
const bareFigure = new RegExp(`^(?:£\\s?)?(?:\\d[\\d,]*(?:\\.\\d{1,2})?|${word}(?:[ -]${word})*)(?: pounds?| quid)?`
  + `(?: each| apiece| per [a-z]+(?: metre)?| a (?:square )?metre)?\\s*(?:$|[.;!?,\\n]|(?:including|inc|plus|\\+|ex|excluding)\\b|(?:at|for) (?:£|\\d|${word}\\b))`, "iu");
/** The room the words at this offset were read into: the line that holds them, else the last line before them. */
const roomAt = (lines: UnderstoodLine[], at: number) => {
  let room: string | undefined;
  for (const line of lines) {
    const source = line.description.provenance;
    if (source.kind !== "extracted" || source.span.start > at) continue;
    if (source.span.end >= at) return line.areaKey;
    room = line.areaKey;
  }
  return room;
};
export function unresolvedChanges(text: string, lines: UnderstoodLine[]): Cell[] {
  const holds: Cell[] = [];
  const held = new Set<number>();
  for (const match of text.matchAll(changeFigure)) {
    if (!bareFigure.test(text.slice(match.index + match[0].length, match.index + match[0].length + 160))) continue;
    const noun = singular(match.groups!.item!.toLowerCase().split(" ").at(-1)!);
    const correction = text.slice(match.index, match.index + 380).split(/[;!?\n]|\.(?!\d)/u, 1)[0]!;
    holds.push({ value: correction, start: match.index, correction });
    // Earlier lines are held only in the room the change was said in.
    const room = roomAt(lines, match.index);
    for (const line of lines) {
      const source = line.description.provenance;
      if (source.kind === "extracted" && source.span.start < match.index && !held.has(source.span.start) && mentions(line, noun)
        && (room === undefined || line.areaKey === room)) {
        holds.push({ value: line.description.value, start: source.span.start, correction });
        held.add(source.span.start);
      }
    }
  }
  return holds;
}

function instruction(text: string) {
  const marker = verb.exec(text);
  if (!marker || /\b(?:vat|gross|net)\b|^\s*JOB:/imu.test(text)) return null;
  const at = marker.index + marker[0].length;
  const body = /^[^.;!?\n]{1,100}(?:\.\d{1,2}[^.;!?\n]{0,32})?(?=[.;!\n]|$)/u.exec(text.slice(at, at + 136))?.[0].trimEnd();
  if (!body || text[at + body.length] === "." && /\d/u.test(text[at + body.length + 1] ?? "")) return null;
  const change = /^change/iu.test(marker[0]);
  const match = (change ? changeCount : counted).exec(body) ?? named.exec(body);
  if (!match?.groups || !match.indices?.groups) return null;
  const runOn = unpunctuatedSpeech(text);
  if (runOn && misheardHalls(text).length) return null;
  const marked = markRoomMoves(text, runOn);
  const before = marked.slice(0, marker.index).trimEnd();
  const previous = before.replace(/[.,;!]+$/u, "").split(/[.;!\n]/u).at(-1)!.trim();
  const room = roomOnly.exec(previous)?.[1];
  // An unrecognised move ("back in the pantry") must not inherit the previous room.
  if (!room && !/(?:\d|\b(?:each|apiece|pounds?|quid|metre))$/iu.test(previous)) return null;
  const start = room ? before.lastIndexOf(previous) : marker.index;
  const end = at + body.length;
  const next = text.slice(end).replace(/^[.;!\s]+/u, "").split(/[.;!\n]/u, 1)[0]!;
  if (next && !roomOnly.test(next) && !workClause(next)) return null;
  // Keep any room heading for the next item and keep every other source offset unchanged.
  const cut = before.endsWith(",") ? before.length - 1 : marker.index;
  const rest = marked.slice(0, cut) + " ".repeat(end - cut) + marked.slice(end);
  if (spokenCorrection.test(rest) || verb.test(rest)) return null;
  return { rest, room, start, end, at, words: match.groups, positions: match.indices.groups };
}

// A room mentioned in a title or a line of work need not be the current heading.
function hasHeading(job: Reading, key: string, text: string, roomAt: number) {
  const first = job.lines.find(line => line.areaKey === key)?.description.provenance;
  if (first?.kind !== "extracted" || first.span.start <= roomAt) return false;
  const start = Math.max(text.lastIndexOf(".", roomAt), text.lastIndexOf("\n", roomAt), text.lastIndexOf(";", roomAt)) + 1;
  return roomOnly.test(text.slice(start, first.span.start).trim().replace(/[.;!]+$/u, ""));
}

/** Re-read the original work using all the ordinary holds. Never infer a rate from a lump sum. */
export function correctedReading(sourceId: string, text: string, numbers: SpokenNumberReader,
  read: (id: string, text: string) => Reading): VoiceReading | null {
  const edit = instruction(text);
  if (!edit) return null;
  // FV-01 (#1435 review 2, finding 6): a failed re-read falls back to the ordinary reading instead of throwing here.
  let job: Reading;
  try { job = read(sourceId, edit.rest); } catch { return null; }
  const room = edit.room ?? job.timeline.findLast(entry => entry.start < edit.start)?.name;
  const area = job.areas.find(a => a.name.value.toLowerCase() === room?.toLowerCase());
  if (!area || area.kind === "whole_job" || area.name.provenance.kind !== "extracted"
    || job.wholeJobPrice || job.areaPrices.some(p => p.areaKey === area.key)) return null;
  if (!edit.room && !hasHeading(job, area.key, edit.rest, area.name.provenance.span.start)) return null;

  const item = singular(edit.words.item!.toLowerCase());
  const noun = item.split(" ").at(-1)!;
  const matches = job.lines.filter(line => line.areaKey === area.key && line.description.provenance.kind === "extracted"
    && line.description.provenance.span.start < edit.start && mentions(line, noun));
  if (matches.length !== 1) return null;
  const original = matches[0]!;
  const { description, unitPricePence, priceBasis, unit } = original;
  const index = job.lines.indexOf(original);
  if (description.provenance.kind !== "extracted" || unitPricePence.provenance.kind !== "extracted" || unitPricePence.value === null
    || unitPricePence.provenance.span.start < description.provenance.span.end
    || job.questions.some(q => q.lineIndex === index || q.lineIndex === undefined)) return null;
  const each = priceBasis === "each";
  const subject = each ? unit.value : description.value;
  if (!subject || !` ${singular(subject.toLowerCase())}`.endsWith(` ${item}`)) return null;
  if (each && (!original.quantity.value || !description.value.endsWith(subject))) return null;
  const { count, price, basis } = edit.words;
  const expected = each ? "each" : priceBasis === "per_unit" ? (unit.value === "m²" ? "square metre" : "metre") : "";
  if (price && (basis ?? "").trim().toLowerCase().replace(/^(?:a|per) /u, "") !== expected) return null;
  if (count && !each || !basis && price && !/£|\b(?:pounds?|quid)\b/iu.test(text.slice(edit.at, edit.end))) return null;

  const quantity = count ? numbers.count(count) : null;
  const pence = price ? numbers.money(price) : null;
  if (count && !quantity || price && !pence) return null;
  try {
    calculateNetLine(parseQuantity(String(quantity ?? original.quantity.value ?? 1)), money(pence ?? unitPricePence.value));
  } catch (error) {
    if (error instanceof MoneyError || error instanceof RangeError) return null;
    throw error;
  }
  const span = (start: number, end: number): Span => ({ sourceId, sourceVersion: 1, start, end });
  const cite = (field: string) => {
    const [from, to] = edit.positions[field]!;
    return { kind: "extracted" as const, span: span(edit.at + from, edit.at + to) };
  };
  const priceEnd = unitPricePence.provenance.span.end;
  const qualifier = /^\s*(?:each|apiece|a piece|(?:per|a) (?:square )?metre)\b/iu.exec(text.slice(priceEnd));
  const end = priceEnd + (qualifier?.[0].length ?? 0);
  if (end > edit.start) return null;
  // Don't leave "Fit three handles" on a four-handle draft. The composed description
  // is inferred, while both passages and the changed numbers cite the untouched words.
  let revised = description;
  if (count && String(quantity) !== original.quantity.value) {
    const old = original.quantity.provenance;
    const work = description.provenance.span;
    if (old.kind !== "extracted" || old.span.start < work.start || old.span.end > work.end) return null;
    const value = text.slice(work.start, old.span.start) + count + text.slice(old.span.end, work.end);
    if (value.length > 500) return null;
    revised = { value, provenance: { kind: "inferred", note: "Count corrected by voice" } };
  }
  const line: VoiceLine = { ...original, description: revised,
    quantity: quantity ? { value: String(quantity), provenance: cite("count") } : original.quantity,
    unitPricePence: pence ? { value: pence, provenance: cite("price") } : unitPricePence,
    correctedByVoice: true, correctionSpans: [span(description.provenance.span.start, end), span(edit.start, edit.end)] };
  return { ...job, lines: job.lines.map(item => item === original ? line : item) };
}
