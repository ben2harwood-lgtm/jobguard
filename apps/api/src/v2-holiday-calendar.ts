import { FixtureReadinessAdapters, type HolidayReading } from "./readiness-adapters.js";

/**
 * V2-E4: the local V2 workday calendar. A checked-in, synthetic reading of the England and Wales bank
 * holidays published on gov.uk (as of 6 Dec 2026), read through readHolidays like any other holiday
 * reading. Outside 2026 and 2027, or after it expires, the calendar is unknown and nothing is ready.
 * It is never fetched and owns no endpoint.
 */
export const englandAndWalesBankHolidays: HolidayReading = Object.freeze({
  version: "readiness-holidays.v1", synthetic: true, revision: "gov-uk-bank-holidays-2026-12-06",
  observedAt: "2026-12-06T00:00:00.000Z", expiresAt: "2028-01-01T00:00:00.000Z",
  jurisdiction: "england-and-wales", from: "2026-01-01", through: "2027-12-31",
  holidays: Object.freeze([
    "2026-01-01", "2026-04-03", "2026-04-06", "2026-05-04", "2026-05-25", "2026-08-31", "2026-12-25", "2026-12-28",
    "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-08-30", "2027-12-27", "2027-12-28",
  ]) as string[],
});

export const localV2HolidayAdapters = new FixtureReadinessAdapters({ weather: [], holidays: [englandAndWalesBankHolidays] });
