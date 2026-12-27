// CW-26 wave 3, CW-33: the builder's own two reminders on Today, never sent to a customer.
// - Daily, from 6pm UK time: a live job with no diary note today ("Anything to add for today?").
// - Friday, from 3pm UK time: a live job whose Friday update for this week isn't sent yet.
// At most one prompt a day: Friday's wins on a Friday evening, and "Not today" hides either until tomorrow.
// Each has its own switch, kept on this phone (there are no builder email reminders to reuse).

export type NudgeKind = "daily" | "friday";
export type NudgePrefs = { daily: boolean; friday: boolean };
export const DEFAULT_PREFS: NudgePrefs = { daily: true, friday: true };

const PARTS = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false, weekday: "short" });

/** The UK calendar day (YYYY-MM-DD), hour (0-23) and weekday (0 Monday … 6 Sunday) of an instant. */
export function londonClock(now: Date) {
  const part = (type: string) => PARTS.formatToParts(now).find(item => item.type === type)?.value ?? "";
  const day = `${part("year")}-${part("month")}-${part("day")}`;
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(part("weekday"));
  return { day, hour: Number(part("hour")) % 24, weekday };
}

/** The Monday (UK calendar) of the week holding `now`, as the Friday update's `week` query wants it. */
export function londonMonday(now: Date) {
  const { day, weekday } = londonClock(now);
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - weekday);
  return date.toISOString().slice(0, 10);
}

/** Which prompt may show now, before looking at any job: Friday's from 3pm on a Friday, otherwise the daily one from 6pm. */
export function nudgeWindow(now: Date, prefs: NudgePrefs, dismissedDay: string | null): NudgeKind | null {
  const { day, hour, weekday } = londonClock(now);
  if (dismissedDay === day) return null;
  if (weekday === 4 && hour >= 15 && prefs.friday) return "friday";
  if (hour >= 18 && prefs.daily) return "daily";
  return null;
}

/** True when any of the job's diary notes was received on the given UK day. */
export function loggedOn(day: string, receivedAt: readonly string[]) {
  return receivedAt.some(instant => londonClock(new Date(instant)).day === day);
}

const prefsKey = (scope: string) => `cw33.nudges.v1:${scope}`;
const dismissKey = (scope: string) => `cw33.nudges.dismissed.v1:${scope}`;
/** The switches for this firm on this phone. Anything unreadable counts as both on. */
export function readPrefs(scope: string | null): NudgePrefs {
  if (!scope) return DEFAULT_PREFS;
  try {
    const raw = JSON.parse(localStorage.getItem(prefsKey(scope)) ?? "null") as Partial<NudgePrefs> | null;
    return { daily: raw?.daily !== false, friday: raw?.friday !== false };
  } catch { return DEFAULT_PREFS; }
}
export function writePrefs(scope: string | null, prefs: NudgePrefs) {
  if (!scope) return;
  try { localStorage.setItem(prefsKey(scope), JSON.stringify(prefs)); } catch { /* The switch shows as it was. */ }
}
export function readDismissed(scope: string | null): string | null {
  if (!scope) return null;
  try { return localStorage.getItem(dismissKey(scope)); } catch { return null; }
}
export function dismissToday(scope: string | null, now: Date) {
  if (!scope) return;
  try { localStorage.setItem(dismissKey(scope), londonClock(now).day); } catch { /* It shows again on the next visit. */ }
}
