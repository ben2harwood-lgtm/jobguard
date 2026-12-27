import { describe, expect, it } from "vitest";
import { customerV1, isIndividual, jobPartiesCommandV1, partyMatchName, sameCustomerProposals, siteMatchKey, siteV1, ukPostcodeV1 } from "./job-parties.js";
const site = { version: "site.v1", addressLines: ["14 Fictional Street"], town: "London", postcode: "sw1a1aa" };
describe("customer.v1, site.v1 and job-parties.v1", () => {
  it.each(["Second\nThird", "Second\rThird", "Second\r\nThird", "\nSecond", "Second\r"])("rejects CR/LF in an individual address line: %j", line => {
    const invalidSite = { ...site, addressLines: ["First line", line] };
    expect(siteV1.safeParse(invalidSite).success).toBe(false);
    expect(jobPartiesCommandV1.safeParse({ version: "job-parties-command.v1", commandId: "11111111-1111-4111-8111-111111111111", action: "create_site", site: invalidSite }).success).toBe(false);
  });
  it("normalizes UK postcodes and rejects malformed postcodes, UPRNs and types", () => {
    for (const postcode of ["sw1a1aa", "SW1A  1AA", " sw1a 1aa "]) expect(ukPostcodeV1.parse(postcode)).toBe("SW1A 1AA");
    for (const postcode of ["N1 1AA", "M1 1AE", "B33 8TH", "CR2 6XH", "DN55 1PT", "GIR 0AA", "EC1A 1BB", "W1A 0AX"]) expect(ukPostcodeV1.safeParse(postcode).success).toBe(true);
    for (const postcode of ["fake", "N1AA", "A1AA", "SW1A 1A", "ZZ1 1ZZ", "SW1A 1CI", "SW1A1AA123"]) expect(ukPostcodeV1.safeParse(postcode).success).toBe(false);
    expect(siteV1.safeParse({ ...site, uprn: "12-34" }).success).toBe(false);
    expect(customerV1.safeParse({ version: "customer.v1", name: "Fixture", type: "homeowner" }).success).toBe(false);
  });
  it("derives isIndividual and discards client authority fields", () => {
    const customer = customerV1.parse({ version: "customer.v1", name: "Fixture", type: "business", isIndividual: true, tenantId: "forged", provenance: "work_order_import" });
    expect(customer).toEqual({ version: "customer.v1", name: "Fixture", type: "business" }); expect(isIndividual(customer)).toBe(false);
    expect(isIndividual({ type: "person" })).toBe(true);
  });
  it("keys normalized addresses and UPRNs deterministically, preserving flats and ambiguity", () => {
    expect(siteMatchKey(site)).toBe(siteMatchKey({ ...site, postcode: "SW1A 1AA", addressLines: [" 14 fictional street "] }));
    expect(siteMatchKey({ ...site, unit: "Flat 1" })).not.toBe(siteMatchKey({ ...site, unit: "Flat 2" }));
    expect(siteMatchKey({ ...site, unit: "Flat 1" })).not.toBe(siteMatchKey(site));
    expect(siteMatchKey({ ...site, uprn: "00123" })).toBe(siteMatchKey({ ...site, uprn: "123", addressLines: ["A corrected spelling"] }));
    expect(siteMatchKey({ ...site, uprn: "123", unit: "1" })).not.toBe(siteMatchKey({ ...site, uprn: "123", unit: "2" }));
    expect(siteMatchKey({ ...site, addressLines: ["14 Fictional St"] })).not.toBe(siteMatchKey(site));
  });
  it("validates versioned command inputs without accepting provenance or tenant authority", () => {
    const result = jobPartiesCommandV1.parse({ version: "job-parties-command.v1", action: "create_customer", commandId: "11111111-1111-4111-8111-111111111111", customer: { version: "customer.v1", name: "Fixture", type: "person" }, tenantId: "wrong", provenance: "work_order_import" });
    expect(result).not.toHaveProperty("tenantId"); expect(result).not.toHaveProperty("provenance");
  });
});

describe("atomic party form validation", () => {
  it("validates the whole form and returns bounded named errors without raw input", async () => {
    const { jobPartiesFormV1, partiesFieldErrors } = await import("./job-parties.js");
    const parsed = jobPartiesFormV1.safeParse({ version: "job-parties-command.v1", commandId: "11111111-1111-4111-8111-111111111111", action: "save_form",
      expectedJobRevision: 0, expectedBindingId: null, customer: { version: "customer.v1", name: "", type: "person" }, customerRef: null,
      site: { ...site, postcode: "ZZ1 1ZZ", town: "" }, savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null,
      confirmSamePlace: false, payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false });
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("Expected invalid complete form");
    expect(partiesFieldErrors(parsed.error.issues)).toEqual([
      { field: "name", message: "Check Customer name. Nothing was saved." },
      { field: "town", message: "Check Town. Nothing was saved." },
      { field: "postcode", message: "Check UK postcode. Use a valid-format practice postcode, such as SW1A 1AA. Nothing was saved." },
    ]);
    expect(partiesFieldErrors(Array.from({ length: 100 }, () => ({ path: ["customer", "email"] })))).toEqual([{ field: "email", message: "Check Practice email (.invalid only). Nothing was saved." }]);
  });
});

describe("DF-9 same customer proposals", () => {
  const c = (id: string, name: string, contact: { email?: string; phone?: string } = {}) => ({
    id, revisionId: id.replace(/^./u, "f"), revision: 1, customer: { version: "customer.v1" as const, name, type: "person" as const, ...contact },
  });
  const s = (id: string, postcode: string, line = "14 Fictional Street", unit?: string) => ({ id, revisionId: id.replace(/^./u, "e"), matchKey: "[]",
    site: { version: "site.v1" as const, addressLines: [line], town: "Sampleford", postcode, ...(unit ? { unit } : {}) } });
  const A = "a0000000-0000-4000-8000-000000000001", B = "b0000000-0000-4000-8000-000000000002", S = "c0000000-0000-4000-8000-000000000003", T = "d0000000-0000-4000-8000-000000000004";
  const view = { customers: [c(A, "Mrs. Jane O'Brien"), c(B, "Jane Smith")], sites: [s(S, "ZY1 0AA"), s(T, "ZY9 9ZZ", "2 Other Road")],
    pairs: [{ customerId: A, siteId: S }, { customerId: B, siteId: T }], currentIds: null };
  const draft = { name: "jane obrien", postcode: "zy10aa", addressLine: "14 Fictional Street", town: "Sampleford", unit: "" };
  it("matches the same name and postcode, ignoring title, case, spacing and apostrophes", () => {
    expect(partyMatchName("Mrs. Jane O'Brien")).toBe("jane obrien");
    expect(sameCustomerProposals(view, draft).map(m => [m.customer.id, m.site?.id ?? null, m.sameUnit])).toEqual([[A, S, true]]);
  });
  it("needs both: a different postcode or a different name proposes nothing", () => {
    expect(sameCustomerProposals(view, { ...draft, postcode: "ZY9 9ZZ" })).toEqual([]);
    expect(sameCustomerProposals(view, { ...draft, name: "Jane Smith" })).toEqual([]);
    expect(sameCustomerProposals(view, { ...draft, name: "" })).toEqual([]);
    expect(sameCustomerProposals(view, { ...draft, postcode: "", addressLine: "" })).toEqual([]);
  });
  it("uses the first address line only while no postcode is typed (the spoken-quote suggestion has none)", () => {
    expect(sameCustomerProposals(view, { ...draft, postcode: "", addressLine: " 14  fictional street" })).toHaveLength(1);
    expect(sameCustomerProposals(view, { ...draft, postcode: "ZY9 9ZZ", addressLine: "14 Fictional Street" })).toEqual([]);
  });
  it("offers the customer but keeps a different flat separate", () => {
    expect(sameCustomerProposals(view, { ...draft, unit: "Flat 2" })[0]?.sameUnit).toBe(false);
  });
  it("reuses the saved place only when every address field matches exactly, otherwise the customer only", () => {
    const floors = { ...view, sites: [{ ...s(S, "ZY1 0AA"), site: { ...s(S, "ZY1 0AA").site, addressLines: ["14 Fictional Street", "Ground Floor"], uprn: "100023336956" } }] };
    const all = { ...draft, addressLine: "14 Fictional Street", moreLines: ["Ground Floor"], town: "Sampleford", uprn: "100023336956" };
    const offer = (extra: Partial<Parameters<typeof sameCustomerProposals>[1]>) => sameCustomerProposals(floors, { ...all, ...extra })[0]?.sameUnit;
    expect(offer({})).toBe(true);
    expect(offer({ addressLine: " 14  fictional street", moreLines: [" ground  floor "], town: "sampleford", postcode: "zy1 0aa" })).toBe(true);
    expect(offer({ moreLines: ["First Floor"] })).toBe(false);
    expect(offer({ moreLines: [] })).toBe(false);
    expect(offer({ town: "Otherford" })).toBe(false);
    expect(offer({ town: "" })).toBe(false);
    expect(offer({ uprn: "100023336957" })).toBe(false);
    expect(offer({ addressLine: "12 Fictional Street" })).toBe(false);
  });
  it("matches on phone or email even without a saved site or at a different postcode, and ignores formatting", () => {
    const withContact = {
      customers: [c(A, "Mrs. Jane O'Brien", { email: "jane@example.invalid", phone: "07700 900111" }), c(B, "No Site Customer", { phone: "(01632) 960-111", email: "nosite@example.invalid" })],
      sites: [s(S, "ZY1 0AA")],
      pairs: [{ customerId: A, siteId: S }],
      currentIds: null,
    };
    // Customer with no saved site matches on phone or email, never on name alone.
    expect(sameCustomerProposals(withContact, { name: "No Site Customer", postcode: "M1 1AE", addressLine: "9 New Road", town: "Manchester", unit: "" })).toEqual([]);
    expect(sameCustomerProposals(withContact, { name: "Different Name", postcode: "M1 1AE", addressLine: "9 New Road", town: "Manchester", unit: "", phone: "+44 (0) 1632 960 111" })
      .map(m => [m.customer.id, m.site?.id ?? null, m.sameUnit])).toEqual([[B, null, false]]);
    expect(sameCustomerProposals(withContact, { name: "", postcode: "", addressLine: "", unit: "", email: "  NOSITE@example.invalid " })
      .map(m => [m.customer.id, m.site?.id ?? null, m.sameUnit])).toEqual([[B, null, false]]);
    // Customer with a saved site at another postcode matches once without offering that old site.
    expect(sameCustomerProposals(withContact, { name: "J O'Brien", postcode: "M1 1AE", addressLine: "9 New Road", town: "Manchester", unit: "", phone: "+44 7700 900111" })
      .map(m => [m.customer.id, m.site?.id ?? null, m.sameUnit])).toEqual([[A, null, false]]);
    expect(sameCustomerProposals(withContact, { name: "J O'Brien", postcode: "M1 1AE", addressLine: "9 New Road", town: "Manchester", unit: "", phone: "0044 7700 900111" })
      .map(m => [m.customer.id, m.site?.id ?? null, m.sameUnit])).toEqual([[A, null, false]]);
    // Matching phone/email at the exact saved place proposes the customer and place once (no duplicate site-less entry).
    expect(sameCustomerProposals(withContact, { name: "J O'Brien", postcode: "ZY1 0AA", addressLine: "14 Fictional Street", town: "Sampleford", unit: "", email: "JANE@example.invalid" })
      .map(m => [m.customer.id, m.site?.id ?? null, m.sameUnit])).toEqual([[A, S, true]]);
    // Blank or punctuation-only phone/email does not match.
    expect(sameCustomerProposals(withContact, { name: "Other", postcode: "M1 1AE", addressLine: "9 New Road", unit: "", phone: "--", email: "   " })).toEqual([]);
    // Job's own current customer is never proposed even on phone/email match.
    expect(sameCustomerProposals({ ...withContact, currentIds: { bindingId: T, customerId: B, payingPartyId: B, siteId: S } },
      { name: "No Site Customer", postcode: "M1 1AE", addressLine: "9 New Road", unit: "", phone: "01632960111", email: "nosite@example.invalid" })).toEqual([]);
  });
  it("never proposes ids that aren't listed, nor the job's own customer", () => {
    expect(sameCustomerProposals({ ...view, pairs: [{ customerId: A, siteId: "e0000000-0000-4000-8000-000000000009" }] }, draft)).toEqual([]);
    expect(sameCustomerProposals({ ...view, currentIds: { bindingId: T, customerId: A, payingPartyId: A, siteId: S } }, draft)).toEqual([]);
  });
});
