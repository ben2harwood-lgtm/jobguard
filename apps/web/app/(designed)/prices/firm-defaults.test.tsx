import { describe, expect, it } from "vitest";
import { defaultsCommand, formOf } from "./firm-defaults";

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
});
