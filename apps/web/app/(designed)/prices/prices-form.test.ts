import { describe, expect, it } from "vitest";
import { priceBookRateCommandV1 } from "@jobguard/db";
import { blankDraft, commandFor, draftOf, priceText, problems, problemText, toPence, type Draft } from "./prices-form";

const ids = { commandId: "11111111-1111-4111-8111-111111111111", rateId: "22222222-2222-4222-8222-222222222222" };
const draft = (patch: Partial<Draft>): Draft => ({ ...blankDraft, name: "Double socket", price: "65", ...patch });

describe("V2-Q92-UI price form", () => {
  it("reads pounds exactly and refuses anything that is not a plain amount", () => {
    expect([toPence("65"), toPence("65.5"), toPence("£65.50"), toPence(" 0.01 ")]).toEqual([6500, 6550, 6550, 1]);
    for (const text of ["", "£", "12,50", "65.505", "-5", "1e3", "sixty", "1234567"]) expect(toPence(text)).toBeNull();
  });

  it("says each problem in plain words before anything is sent", () => {
    expect(problems(draft({}))).toEqual([]);
    expect(problems(draft({ name: " " }))).toEqual(["Give the price a name, such as “Double socket”."]);
    expect(problems(draft({ kind: "labour", unit: "each" }))).toEqual(["Labour is priced by the day or the hour."]);
    expect(problems(draft({ price: "0" }))).toEqual(["A price must be more than £0.00."]);
    expect(problems(draft({ price: "100000.01" }))).toEqual(["A price can be at most £100,000 a unit."]);
    expect(problems(draft({ kind: "material", markup: "501" }))).toEqual(["Markup is a whole percentage from 0 to 500."]);
    expect(problems(draft({ kind: "material", markup: "12.5" }))).toEqual(["Markup is a whole percentage from 0 to 500."]);
  });

  it("builds a command the price book accepts, for a new rate, a change and taking one out", () => {
    const added = commandFor(draft({ unit: " Each " }), ids);
    expect(priceBookRateCommandV1.parse(added)).toMatchObject({ rateId: ids.rateId, expectedRevision: 0, unit: "each", pencePerUnit: 6500 });
    const material = commandFor(draft({ kind: "material", name: "Tile adhesive", unit: "bag", price: "18", markup: "20" }), ids);
    expect(priceBookRateCommandV1.parse(material).markupBasisPoints).toBe(2000);
    const rate = { rateId: "33333333-3333-4333-8333-333333333333", revision: 2, kind: "labour" as const, name: "Electrician",
      trade: "Electrics" as const, unit: "day", pencePerUnit: 24000, markupBasisPoints: 0, retired: false, recordedAt: "" };
    const changed = commandFor({ ...draftOf(rate), price: "250" }, ids);
    expect(priceBookRateCommandV1.parse(changed)).toMatchObject({ rateId: rate.rateId, expectedRevision: 2, pencePerUnit: 25000, retired: false });
    expect(priceBookRateCommandV1.parse(commandFor(draftOf(rate), ids, true))).toMatchObject({ expectedRevision: 2, retired: true });
    // Every draft the form lets through is one the price book accepts.
    for (const kind of ["item", "labour", "material"] as const) {
      const candidate = draft({ kind, unit: kind === "labour" ? "hour" : "m2", markup: kind === "material" ? "500" : "0", price: "100000" });
      expect(problems(candidate)).toEqual([]);
      expect(priceBookRateCommandV1.safeParse(commandFor(candidate, ids)).success).toBe(true);
    }
  });

  it("shows the sell price a quote uses", () => {
    expect(priceText({ kind: "labour", unit: "day", pencePerUnit: 24000, markupBasisPoints: 0 })).toBe("£240.00 a day");
    expect(priceText({ kind: "item", unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 })).toBe("£65.00 each");
    expect(priceText({ kind: "material", unit: "bag", pencePerUnit: 1800, markupBasisPoints: 2000 })).toBe("£18.00 cost + 20% = £21.60 per bag");
    // Half to even, once: £0.25 + 50% = 37.5p -> 38p; £0.05 + 50% = 7.5p -> 8p; £0.03 + 50% = 4.5p -> 4p.
    expect(priceText({ kind: "material", unit: "each", pencePerUnit: 3, markupBasisPoints: 5000 })).toBe("£0.03 cost + 50% = £0.04 each");
  });

  it("turns a refusal code into a plain message, and an unknown one into a safe default", () => {
    expect(problemText("PRICE_BOOK_VERSION_CONFLICT")).toContain("changed somewhere else");
    expect(problemText("FORBIDDEN")).toContain("Only someone who can edit");
    expect(problemText(undefined)).toBe("Your prices could not be reached. Nothing was changed. Try again in a moment.");
  });
});
