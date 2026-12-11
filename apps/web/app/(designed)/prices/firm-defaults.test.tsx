import { describe, expect, it } from "vitest";
import { defaultsAnswer, defaultsCommand, formOf } from "./firm-defaults";

describe("Q147 firm defaults form", () => {
  it("reads percentages and days exactly, and an empty deposit or days as none", () => {
    expect(defaultsCommand({ markup: "15", deposit: "25", days: "14" })).toEqual({ markupBasisPoints: 1500, depositBasisPoints: 2500, daysToPay: 14 });
    expect(defaultsCommand({ markup: "12.5%", deposit: "", days: "" })).toEqual({ markupBasisPoints: 1250, depositBasisPoints: null, daysToPay: null });
    expect(defaultsCommand({ markup: "", deposit: "100", days: "0" })).toEqual({ markupBasisPoints: 0, depositBasisPoints: 10000, daysToPay: 0 });
  });
  it("refuses anything it would have to guess or round, with a plain reason", () => {
    for (const form of [{ markup: "501", deposit: "", days: "" }, { markup: "1.234", deposit: "", days: "" }, { markup: "-1", deposit: "", days: "" },
      { markup: "0", deposit: "0", days: "" }, { markup: "0", deposit: "101", days: "" }, { markup: "0", deposit: "ten", days: "" },
      { markup: "0", deposit: "", days: "366" }, { markup: "0", deposit: "", days: "7.5" }, { markup: "0", deposit: "", days: "07" }]) {
      expect(defaultsCommand(form)).toHaveProperty("problem");
    }
  });
  it("shows saved defaults back as typed", () => {
    expect(formOf({ revision: 2, markupBasisPoints: 1250, depositBasisPoints: 2000, daysToPay: 30 })).toEqual({ markup: "12.5", deposit: "20", days: "30" });
    expect(formOf(null)).toEqual({ markup: "0", deposit: "", days: "" });
  });
  it("Codex #1376: an answer for another session is never used, and a failed lookup is told apart from no defaults", () => {
    const defaults = { revision: 1, markupBasisPoints: 1500, depositBasisPoints: null, daysToPay: null };
    expect(defaultsAnswer(200, { defaults, session: "mine" }, "mine")).toEqual({ defaults });
    expect(defaultsAnswer(200, { defaults: null, session: "mine" }, "mine")).toEqual({ defaults: null });
    expect(defaultsAnswer(200, { defaults, session: "theirs" }, "mine")).toBe("switched");
    expect(defaultsAnswer(200, { defaults }, "mine")).toBe("switched");
    expect(defaultsAnswer(409, { code: "PRICE_BOOK_SESSION_CHANGED" }, "mine")).toBe("switched");
    for (const status of [401, 403, 404]) expect(defaultsAnswer(status, { code: "FORBIDDEN" }, "mine")).toBe("hidden");
    expect(defaultsAnswer(503, { code: "FIRM_DEFAULT_UNAVAILABLE" }, "mine")).toBe("failed");
    expect(defaultsAnswer(200, null, "mine")).toBe("failed");
  });
  it("says what an empty deposit means", () => {
    expect(defaultsCommand({ markup: "0", deposit: "x", days: "" })).toEqual({ problem: expect.stringContaining("usual stages (30% deposit)") });
  });
});
