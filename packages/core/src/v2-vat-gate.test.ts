import { describe, expect, it } from "vitest";
import { normaliseVatNumber, v2VatGate, V2_VAT_REFUSALS, type V2VatChecklist } from "./v2-vat-gate.js";

const registered = { revision: 2, registered: true, vatNumber: "GB123456789" };
const account = { currency: "GBP", taxPolicyVersion: "candidate_m1_standard_v1" };
const yes = (changes: Partial<V2VatChecklist> = {}): V2VatChecklist => ({ version: "v2-vat-checklist.v1", vatNumberShown: "GB 123 4567 89",
  customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false, ...changes });

describe("Q133 V2 VAT safety gate", () => {
  it("a GB number is 9 or 12 digits; spaces and a missing GB are tidied, nothing else is guessed", () => {
    expect(normaliseVatNumber("gb 123 4567 89")).toBe("GB123456789");
    expect(normaliseVatNumber("123456789012")).toBe("GB123456789012");
    for (const bad of ["GB12345678", "GB1234567890", "GB12345678901", "GB1234567890123", "XI123456789", "GBGD001", ""]) {
      expect(normaliseVatNumber(bad)).toBeNull();
    }
  });

  it("issues only for a registered builder, a private customer, an existing home, 20%, no retention, in pounds", () => {
    expect(v2VatGate(registered, yes(), account)).toEqual({ allowed: true, vatNumber: "GB123456789", registrationRevision: 2 });
  });

  it("refuses every other case with its own plain reason", () => {
    const cases: [Parameters<typeof v2VatGate>, keyof typeof V2_VAT_REFUSALS][] = [
      [[null, yes(), account], "VAT_NOT_REGISTERED"],
      [[{ revision: 1, registered: false, vatNumber: null }, yes(), account], "VAT_NOT_REGISTERED"],
      [[registered, yes({ vatNumberShown: "GB987654321" }), account], "VAT_NUMBER_CHANGED"],
      [[registered, yes(), { ...account, currency: "EUR" }], "VAT_NOT_GBP"],
      [[registered, yes(), { ...account, taxPolicyVersion: "reduced_5" }], "VAT_RATE_NOT_STANDARD"],
      [[registered, yes({ customer: "business" }), account], "VAT_BUSINESS_CUSTOMER"],
      [[registered, yes({ customer: "landlord_or_developer" }), account], "VAT_BUSINESS_CUSTOMER"],
      [[registered, yes({ property: "new_build" }), account], "VAT_REDUCED_RATE_WORK"],
      [[registered, yes({ property: "empty_two_years" }), account], "VAT_REDUCED_RATE_WORK"],
      [[registered, yes({ property: "conversion" }), account], "VAT_REDUCED_RATE_WORK"],
      [[registered, yes({ property: "not_a_home" }), account], "VAT_REDUCED_RATE_WORK"],
      [[registered, yes({ energySavingInstall: true }), account], "VAT_ENERGY_SAVING_WORK"],
      [[registered, yes({ retentionHeld: true }), account], "VAT_RETENTION_HELD"],
    ];
    for (const [input, code] of cases) {
      expect(v2VatGate(...input)).toEqual({ allowed: false, code, reason: V2_VAT_REFUSALS[code] });
      expect(V2_VAT_REFUSALS[code]).toMatch(/draft is kept/u);
    }
  });

  it("a malformed checklist is refused outright", () => {
    expect(() => v2VatGate(registered, { ...yes(), extra: true } as never, account)).toThrow();
  });
});
