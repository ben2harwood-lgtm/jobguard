import { describe, expect, it } from "vitest";
import { BACKUP_KEEP_DAYS, DATA_KEEPING_SCHEDULE, SUB_PROCESSORS, daysLeft, keepPeriodOver, keepUntil } from "./v2-data-keeping.js";

describe("V2-DF-12 keeping job data", () => {
  it("keeps a job 6 years after it ends, or 12 for a deed", () => {
    expect(keepUntil("2026-12-08", "simple")).toBe("2032-12-08");
    expect(keepUntil("2026-12-08", "deed")).toBe("2038-12-08");
  });
  it("moves a 29 February end to 28 February, like Postgres's interval add", () => {
    expect(keepUntil("2028-02-29", "simple")).toBe("2034-02-28");
    expect(keepUntil("2028-02-29", "deed")).toBe("2040-02-29");
  });
  it("is over only from the keep-until day", () => {
    expect(keepPeriodOver("2032-12-08", "2032-12-07")).toBe(false);
    expect(keepPeriodOver("2032-12-08", "2032-12-08")).toBe(true);
    expect(daysLeft("2032-12-08", "2032-12-06")).toBe(2);
    expect(daysLeft("2032-12-08", "2033-01-01")).toBe(0);
  });
  it("refuses a date that isn't one", () => {
    expect(() => keepUntil("2026-02-30", "simple")).toThrow("KEEPING_DATE_INVALID");
    expect(() => keepPeriodOver("soon", "2026-01-01")).toThrow("KEEPING_DATE_INVALID");
  });
  it("deletes job records and saved words with the job, but not accounting records or backups", () => {
    expect(DATA_KEEPING_SCHEDULE.filter(rule => rule.deletedWithJob).map(rule => rule.kind)).toEqual(["job_records", "saved_words"]);
    expect(DATA_KEEPING_SCHEDULE.find(rule => rule.kind === "backups")?.keep).toContain(`${BACKUP_KEEP_DAYS} days`);
    expect(SUB_PROCESSORS.filter(item => item.inUse).map(item => item.name)).toEqual(["Cloudflare"]);
  });
});
