import { z } from "zod";

// Customer text is explicitly reviewed. Only diary notes the builder marked for the customer, then reviewed in the
// draft, may reach it; never copy financial or evidence payloads.
const line = z.string().trim().min(1).max(400).refine(value => {
  if (/[£$€]|\b(?:GBP|USD|EUR)\b|\b\d+\s*(?:pence|pounds?|p)\b/iu.test(value)) return false;
  // Q24 V2-K3-F: a two-decimal number needs an explicit measurement unit or a valid am/pm clock time.
  return [...value.matchAll(/\d+[.,]\d{2}(?!\d)/gu)].every(match => {
    const after = value.slice(match.index + match[0].length);
    return /^\s*(?:mm|cm|m|m2|m²|m3|kg|g|l|ltr|litres?|metres?|sq ?m|lm)(?![\p{L}\p{N}_])/iu.test(after)
      || (/^(?:0?[1-9]|1[0-2])\.[0-5]\d$/u.test(match[0]) && /^\s*(?:am|pm)\b/iu.test(after));
  });
}, "Leave amounts out of the customer update");
export const fridayContentV1 = z.strictObject({
  schema: z.literal("friday-content.v1"),
  thisWeek: z.array(line).max(30), nextWeek: z.array(line).max(30),
  photos: z.array(z.never()).max(0),
});
const date = z.iso.date().refine(value => new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value);
export const fridayQueryV1 = z.strictObject({ week: date });
const fields = { schema: z.literal("friday-command.v1"), commandId: z.uuid(), week: date,
  expectedVersion: z.number().int().min(0).max(10000), clientCreatedAt: z.iso.datetime() };
export const fridayCommandV1 = z.discriminatedUnion("action", [
  z.strictObject({ ...fields, action: z.literal("prepare") }),
  z.strictObject({ ...fields, action: z.literal("edit"), content: fridayContentV1 }),
  z.strictObject({ ...fields, action: z.literal("send"), contentHash: z.string().regex(/^[a-f0-9]{64}$/u) }),
]);
export type FridayContent = z.infer<typeof fridayContentV1>;
export type FridayCommand = z.infer<typeof fridayCommandV1>;
export type FridaySnapshot = {
  commandId: string; week: string; sequence: number; contentVersion: number; content: FridayContent;
  contentHash: string; recipient: string; sentAt: string | null; sentBy: string | null;
};
export const fridayEmpty = { thisWeek: "No work scheduled this week.", nextWeek: "Nothing planned for next week yet.",
  photos: "No photos this week." };
// Shown in the draft instead of the empty-week wording when a plan title was left out, so the builder checks it.
const fridayOmitted = {
  thisWeek: "Some work this week has been left out of this update. Please check before sending.",
  nextWeek: "Some work next week has been left out of this update. Please check before sending.",
};
export function fridayWeekDates(week: string) {
  fridayQueryV1.parse({ week });
  const start = new Date(week + "T00:00:00Z");
  if (start.getUTCDay() !== 1) throw new Error("FRIDAY_WEEK_MUST_START_MONDAY");
  return [0, 7, 14].map(days => new Date(start.getTime() + days * 86400000).toISOString().slice(0, 10));
}
/** CW-05: what happened on site, read from the job's own records: its site-work events and its task progress. */
export type FridaySiteWork = {
  events: readonly { kind: string; factAt: string }[];
  progress: readonly { scopeItemId: string; taskKey: string; kind: string; recordedAt: string }[];
};
export const fridaySiteLines = { started: "Work started on site", finished: "Finished on site", done: (title: string) => {
  // The emitted line carries the 400-character cap, so a long title is shortened to leave room for " (done)".
  const text = title.trim();
  return text.length > 393 ? `${text.slice(0, 392).trimEnd()}… (done)` : `${text} (done)`;
} };
export function fridayContentFromPlan(week: string, tasks: readonly { title: string; scheduledDate?: string | null; key?: string; scopeItemId?: string }[],
  diaryLines: readonly string[] = [], site?: FridaySiteWork): FridayContent {
  const [start, next, end] = fridayWeekDates(week) as [string, string, string];
  const inWeek = (instant: string) => { const day = londonDay(instant); return day >= start && day < next; };
  const safe = (title: string) => line.safeParse(title).success;
  // A task counts as done this week when its latest progress is Done and was recorded this week.
  const latest = new Map<string, { kind: string; recordedAt: string }>();
  for (const row of [...site?.progress ?? []].sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt)))
    latest.set(`${row.scopeItemId}/${row.taskKey}`, row);
  const doneKeys = new Set([...latest].filter(([, row]) => row.kind === "done" && inWeek(row.recordedAt)).map(([key]) => key));
  const isDone = (task: typeof tasks[number]) => task.key !== undefined && task.scopeItemId !== undefined && doneKeys.has(`${task.scopeItemId}/${task.key}`);
  const scheduledAll = (from: string, until: string) => tasks.filter(task => task.scheduledDate && task.scheduledDate >= from && task.scheduledDate < until);
  const scheduled = (from: string, until: string) => scheduledAll(from, until).filter(task => safe(task.title));
  const thisWeekPlan = scheduled(start, next);
  const doneElsewhere = tasks.filter(task => isDone(task) && !thisWeekPlan.includes(task) && safe(task.title));
  // The site's own events this week: the first evidence, and a finish that hasn't been cancelled since.
  const events = site?.events ?? [];
  const finish = events.filter(event => event.kind === "finished_on_site" || event.kind === "finished_cancelled").at(-1);
  const siteLines = [
    ...events.some(event => event.kind === "first_site_evidence" && inWeek(event.factAt)) ? [fridaySiteLines.started] : [],
    // Every emitted line is checked again, so the shortened done line can never fail the content check.
    ...thisWeekPlan.map(task => isDone(task) && safe(fridaySiteLines.done(task.title)) ? fridaySiteLines.done(task.title) : task.title),
    ...doneElsewhere.flatMap(task => safe(fridaySiteLines.done(task.title)) ? [fridaySiteLines.done(task.title)] : []),
    ...finish?.kind === "finished_on_site" && inWeek(finish.factAt) ? [fridaySiteLines.finished] : [],
  ];
  // Plan and site lines first; marked diary lines fill what is left of the 30-line cap. When a plan title was left out, the
  // week's last line says so (one line per week), and the cap keeps room for it.
  const capped = (kept: readonly string[], leftOut: boolean, omitted: string) => leftOut ? [...kept.slice(0, 29), omitted] : kept.slice(0, 30);
  const thisWeek = capped([...siteLines, ...diaryLines.flatMap(text => safe(text) ? [text.trim()] : [])],
    thisWeekPlan.length < scheduledAll(start, next).length, fridayOmitted.thisWeek);
  const nextWeekPlan = scheduled(next, end);
  const nextWeek = capped(nextWeekPlan.map(task => task.title), nextWeekPlan.length < scheduledAll(next, end).length, fridayOmitted.nextWeek);
  return fridayContentV1.parse({ schema: "friday-content.v1", thisWeek, nextWeek, photos: [] });
}
export type DiaryShareState = { diaryEntryId: string; shared: boolean };
export type DiaryRefusal = { entryId: string; reason: "amount" | "too_long" | "empty" };
const londonDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
/** The Europe/London calendar date of an instant, as YYYY-MM-DD. */
export function londonDay(instant: string) { return londonDate.format(new Date(instant)); }
export function diaryRefusal(text: string): DiaryRefusal["reason"] | null {
  const value = text.trim();
  if (!value) return "empty";
  if (value.length > 400) return "too_long";
  return line.safeParse(value).success ? null : "amount";
}
/** Marked notes from the Monday-to-Sunday London week, oldest first. Only text that passes the customer line rule. */
export function diaryLinesForWeek(week: string, entries: readonly { id: string; text: string; evidence: { serverReceivedAt: string } }[],
  shares: readonly DiaryShareState[]) {
  const [start, next] = fridayWeekDates(week) as [string, string, string];
  const marked = new Set(shares.filter(share => share.shared).map(share => share.diaryEntryId));
  const inWeek = entries.filter(entry => { const day = londonDay(entry.evidence.serverReceivedAt); return day >= start && day < next; })
    .filter(entry => marked.has(entry.id))
    .sort((a, b) => Date.parse(a.evidence.serverReceivedAt) - Date.parse(b.evidence.serverReceivedAt) || a.id.localeCompare(b.id));
  const lines: string[] = []; const refused: DiaryRefusal[] = [];
  for (const entry of inWeek) {
    const reason = diaryRefusal(entry.text);
    if (reason) refused.push({ entryId: entry.id, reason }); else lines.push(entry.text.trim());
  }
  return { lines, refused };
}
export function fridayWeekLabel(week: string) {
  fridayQueryV1.parse({ week });
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(week + "T00:00:00Z")).replace(",", "");
}
export function fridayMessage(snapshot: Pick<FridaySnapshot, "content" | "week">) {
  const content = fridayContentV1.parse(snapshot.content);
  return ["Practice sandbox — synthetic data; nothing is sent or charged", `Your Friday update · week of ${fridayWeekLabel(snapshot.week)}`,
    "This week", ...(content.thisWeek.length ? content.thisWeek : [fridayEmpty.thisWeek]),
    "Photos", fridayEmpty.photos, "Next week", ...(content.nextWeek.length ? content.nextWeek : [fridayEmpty.nextWeek])].join("\n");
}
