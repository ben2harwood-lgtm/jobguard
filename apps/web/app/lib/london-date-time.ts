/** A saved instant as a builder reads it: "28 Dec 2026, 09:28", UK time. Anything unreadable is shown as it came. */
export function londonDateTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit",
    minute: "2-digit", timeZone: "Europe/London" }).format(at);
}
