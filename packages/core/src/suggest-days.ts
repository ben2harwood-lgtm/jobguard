// CW-23: "Suggest days" for plan tasks. A pure suggestion: it reads the tasks and a calendar and returns a day for
// each task that has none. Nothing is saved or sent here; the work-plan edits that save the days are the caller's.

/** A working day is 8 hours, the same as "A day" on the plan. */
export const SUGGEST_DAY_MINUTES = 480;
/** Never suggest a day more than three years after the start (CW-06 refuses stage dates further out). */
export const SUGGEST_DAYS_HORIZON_YEARS = 3;

export type SuggestDaysTask = Readonly<{ id: string; position: number; durationMinutes: number; scheduledDate?: string | null | undefined }>;
export type SuggestDaysInput = Readonly<{
  /** The first day work can start, YYYY-MM-DD. A weekend or bank holiday moves to the next working day. */
  startDate: string;
  tasks: readonly SuggestDaysTask[];
  /** Bank holidays (YYYY-MM-DD) to skip. Weekends are always skipped. */
  holidays?: readonly string[] | undefined;
  /** ISO weekdays the firm works, 1 = Monday ... 7 = Sunday. Monday to Friday by default. */
  workingWeekdays?: readonly number[] | undefined;
}>;
export type SuggestedDay = Readonly<{ id: string; date: string }>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

function parseDate(date: string): Date {
  const d = new Date(`${date}T12:00:00Z`);
  if (!ISO_DATE.test(date) || Number.isNaN(d.valueOf()) || d.toISOString().slice(0, 10) !== date) throw new Error("INVALID_SUGGEST_DATE");
  return d;
}

/**
 * Tasks without a day get one, in plan order (position), starting on the first working day on or after startDate.
 * A task starts on the same day as the one before it only if it fits in what is left of that day; otherwise it starts
 * on the next working day. A task longer than a day takes whole working days, and the next task starts after it.
 * Tasks that already have a day keep it and are not counted. A task that would start past the horizon gets no day.
 */
export function suggestDays(input: SuggestDaysInput): SuggestedDay[] {
  const weekdays = new Set(input.workingWeekdays ?? [1, 2, 3, 4, 5]);
  if (![...weekdays].some(day => Number.isInteger(day) && day >= 1 && day <= 7)) throw new Error("INVALID_SUGGEST_WEEKDAYS");
  const holidays = new Set(input.holidays ?? []);
  const cursor = parseDate(input.startDate);
  const limit = new Date(cursor);
  limit.setUTCFullYear(limit.getUTCFullYear() + SUGGEST_DAYS_HORIZON_YEARS);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const working = (d: Date) => weekdays.has(d.getUTCDay() === 0 ? 7 : d.getUTCDay()) && !holidays.has(iso(d));
  // Moves the cursor to the next working day (or stays, when `orToday` and today works). False once past the horizon.
  const advance = (orToday: boolean) => {
    if (!orToday) cursor.setUTCDate(cursor.getUTCDate() + 1);
    while (!working(cursor)) {
      if (cursor > limit) return false;
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return cursor <= limit;
  };

  const open = input.tasks.filter(task => !task.scheduledDate)
    .slice().sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const out: SuggestedDay[] = [];
  if (!advance(true)) return out;
  let used = 0; // minutes already taken on the cursor's day
  for (const task of open) {
    const minutes = Math.max(1, Math.trunc(task.durationMinutes));
    if (used > 0 && used + minutes > SUGGEST_DAY_MINUTES) {
      if (!advance(false)) break;
      used = 0;
    }
    out.push({ id: task.id, date: iso(cursor) });
    used += minutes;
    let reached = true;
    while (used >= SUGGEST_DAY_MINUTES) {
      if (!advance(false)) { reached = false; break; }
      used -= SUGGEST_DAY_MINUTES;
    }
    if (!reached) break;
  }
  return out;
}
