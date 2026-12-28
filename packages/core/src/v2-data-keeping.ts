/**
 * V2-DF-12: what JobGuard Ultimate keeps about a job, for how long, and who else handles it.
 *
 * Ben's decision (8 Dec 2026): a job's records and the builder's saved spoken words are kept for
 * 6 years after the job ends, or 12 years when the contract was signed as a deed (the time a claim
 * can be brought under the Limitation Act 1980, sections 5 and 8), and then deleted. Accounting
 * records keep their own legal basis and are not deleted with the job. Backups expire on their own
 * fixed schedule, so a deletion reaches them when they expire.
 */

export type ContractForm = "simple" | "deed";

export const KEEP_YEARS: Readonly<Record<ContractForm, number>> = Object.freeze({ simple: 6, deed: 12 });

/** Every backup copy is deleted this many days after it is made, so a deletion reaches backups by then. */
export const BACKUP_KEEP_DAYS = 35;

/** The plain line printed on a quote that was made from the builder's spoken notes. */
export const SPOKEN_NOTES_LINE = "This quote was made from the builder's spoken notes; the recording isn't kept.";

export type DataKind = "job_records" | "saved_words" | "accounting" | "backups";

export type KeepingRule = Readonly<{
  kind: DataKind;
  label: string;
  covers: string;
  keep: string;
  basis: string;
  deletedWithJob: boolean;
}>;

export const DATA_KEEPING_SCHEDULE: readonly KeepingRule[] = Object.freeze([
  Object.freeze({ kind: "job_records", label: "Job records",
    covers: "Quote, work plan, crew briefs, open questions and replies, measurements, materials, extras, hire, diary and photos for the job.",
    keep: "6 years after the job ends, or 12 years if the contract was signed as a deed.",
    basis: "Needed to answer a claim about the work, which can be brought for 6 years (12 for a deed).",
    deletedWithJob: true }),
  Object.freeze({ kind: "saved_words", label: "Saved spoken words",
    covers: "The words the builder said or typed to make the quote, and the words said for an extra. The recording itself is never kept.",
    keep: "The same as the job records.",
    basis: "Shows what was said if the quote is disputed.",
    deletedWithJob: true }),
  Object.freeze({ kind: "accounting", label: "Accounting records",
    covers: "Invoices, stage invoices, payments and supplier bills.",
    keep: "As long as tax and company law require for the firm's accounts; not deleted with the job.",
    basis: "HMRC and Companies House record-keeping rules for the firm's own accounts.",
    deletedWithJob: false }),
  Object.freeze({ kind: "backups", label: "Backups",
    covers: "Copies of everything above, kept to recover from a fault.",
    keep: `Each backup is deleted ${BACKUP_KEEP_DAYS} days after it is made.`,
    basis: "A deletion reaches backups when they expire; a restored backup re-applies deletions first.",
    deletedWithJob: false }),
]);

export type SubProcessor = Readonly<{ name: string; does: string; data: string; inUse: boolean }>;

/** Other companies that handle job data for JobGuard Ultimate. */
export const SUB_PROCESSORS: readonly SubProcessor[] = Object.freeze([
  Object.freeze({ name: "Cloudflare", does: "Hosting the app, and hosted speech-to-text when it is switched on.",
    data: "Pages and requests; with hosted speech, the sound of the builder's voice for one call, held in memory and not stored.",
    inUse: true }),
  Object.freeze({ name: "Anthropic", does: "The AI cross-check of a spoken quote, only when the firm switches it on.",
    data: "The saved words of the quote being checked.", inUse: false }),
]);

const DAY_MS = 86_400_000;

/** A calendar date (YYYY-MM-DD) as a UTC midnight timestamp, or null when it isn't one. */
function dateValue(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const value = Date.UTC(year, month - 1, day);
  const check = new Date(value);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day ? value : null;
}

/**
 * The first day the job's records may be deleted: the London date the job ended, plus 6 or 12 years.
 * A job that ended on 29 February is kept until 28 February (the same rule as Postgres's interval add).
 */
export function keepUntil(endedOn: string, form: ContractForm): string {
  const ended = dateValue(endedOn);
  if (ended === null) throw new Error("KEEPING_DATE_INVALID");
  const start = new Date(ended), year = start.getUTCFullYear() + KEEP_YEARS[form];
  const month = start.getUTCMonth(), lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(start.getUTCDate(), lastDay))).toISOString().slice(0, 10);
}

/** Whether the keep period is over on the given London date. */
export function keepPeriodOver(until: string, today: string): boolean {
  const end = dateValue(until), now = dateValue(today);
  if (end === null || now === null) throw new Error("KEEPING_DATE_INVALID");
  return now >= end;
}

/** Whole days until the keep period is over (0 once it is). */
export function daysLeft(until: string, today: string): number {
  const end = dateValue(until), now = dateValue(today);
  if (end === null || now === null) throw new Error("KEEPING_DATE_INVALID");
  return Math.max(0, Math.round((end - now) / DAY_MS));
}
