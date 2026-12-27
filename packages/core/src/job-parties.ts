import { z } from "zod";

export const customerTypes = ["person", "business", "landlord_or_agent", "insurer", "main_contractor", "housing_association", "local_authority"] as const;
const text = z.string().trim().min(1).max(160);
const optionalText = text.optional();
// Check raw input before trimming: each stored string is one line in the address editor.
const addressLine = z.string().regex(/^[^\r\n]*$/u).pipe(text);
export const ukPostcodeV1 = z.string().trim().transform(value => value.toUpperCase().replace(/\s+/gu, ""))
  .pipe(z.string().regex(/^(GIR0AA|[A-PR-UWYZ](?:[0-9][0-9A-HJKPSTUW]?|[A-HK-Y][0-9][0-9ABEHMNPRVWXY]?)[0-9][ABD-HJLNP-UW-Z]{2})$/u))
  .transform(value => `${value.slice(0, -3)} ${value.slice(-3)}`);
export const customerV1 = z.object({ version: z.literal("customer.v1"), name: text, type: z.enum(customerTypes),
  email: z.string().trim().email().max(320).optional(), phone: z.string().trim().min(3).max(40).optional(),
  companyNumber: z.string().trim().regex(/^(?:\d{8}|[A-Z]{2}\d{6})$/u).optional(),
});
export type CustomerV1 = z.infer<typeof customerV1>;
export const isIndividual = (customer: Pick<CustomerV1, "type">): boolean => customer.type === "person";
export const siteV1 = z.object({ version: z.literal("site.v1"), addressLines: z.array(addressLine).min(1).max(4), town: text,
  postcode: ukPostcodeV1, unit: optionalText, uprn: z.string().regex(/^\d{1,12}$/u).optional(),
});
export type SiteV1 = z.infer<typeof siteV1>;
const normalized = (value: string) => value.normalize("NFKC").toUpperCase().trim().replace(/\s+/gu, " ");
/** Length-safe JSON encoding prevents separator collisions; units remain part of UPRN keys. */
export function siteMatchKey(raw: unknown): string {
  const site = siteV1.parse(raw);
  return JSON.stringify(site.uprn ? ["uprn", site.uprn.replace(/^0+(?=\d)/u, ""), normalized(site.unit ?? "")]
    : ["address", site.postcode, site.addressLines.map(normalized), normalized(site.town), normalized(site.unit ?? "")]);
}
const uuid = z.guid({ error: "Invalid uuid" });
export const jobPartiesV1 = z.object({ version: z.literal("job-parties.v1"), customerRevisionId: uuid, siteRevisionId: uuid,
  payingPartyRevisionId: uuid.nullable().prefault(null),
});
export const jobPartiesFormV1 = z.object({
  version: z.literal("job-parties-command.v1"), commandId: uuid, action: z.literal("save_form"),
  expectedJobRevision: z.number().int().nonnegative(), expectedBindingId: uuid.nullable(),
  customer: customerV1,
  customerRef: z.object({ id: uuid, revisionId: uuid, expectedRevision: z.number().int().positive() }).nullable(),
  site: siteV1, savedSiteRevisionId: uuid.nullable(),
  reuseSiteId: uuid.nullable(), expectedReuseRevisionId: uuid.nullable(), confirmSamePlace: z.boolean(),
  payingPartyRevisionId: uuid.nullable(), expectedPayerRevisionId: uuid.nullable(), correct: z.boolean(), reason: z.string().trim().min(1).max(500).optional(),
});
export const jobPartiesCommandV1 = z.discriminatedUnion("action", [
  jobPartiesFormV1,
  z.object({ version: z.literal("job-parties-command.v1"), commandId: uuid, action: z.literal("create_customer"), customer: customerV1 }),
  z.object({ version: z.literal("job-parties-command.v1"), commandId: uuid, action: z.literal("revise_customer"), customerId: uuid, expectedRevision: z.number().int().positive(), customer: customerV1 }),
  z.object({ version: z.literal("job-parties-command.v1"), commandId: uuid, action: z.literal("create_site"), site: siteV1,
    reuseSiteId: uuid.optional(), confirmSamePlace: z.boolean().prefault(false) }),
  z.object({ version: z.literal("job-parties-command.v1"), commandId: uuid, action: z.enum(["bind", "correct"]),
    expectedJobRevision: z.number().int().nonnegative(), parties: jobPartiesV1, reason: z.string().trim().min(1).max(500).optional() }),
]);
export type JobPartiesCommandV1 = z.infer<typeof jobPartiesCommandV1>;
export const jobPartiesSnapshotV1 = z.object({ version: z.literal("job-parties-snapshot.v1"), bindingId: uuid,
  customerRevisionId: uuid, siteRevisionId: uuid, payingPartyRevisionId: uuid,
  customer: customerV1, payingParty: customerV1, site: siteV1,
});
export type JobPartiesSnapshotV1 = z.infer<typeof jobPartiesSnapshotV1>;
export const jobPartiesWorkspaceV1 = z.object({ version: z.literal("job-parties-workspace.v1"), environment: z.literal("synthetic_demo"),
  jobId: uuid, jobRevision: z.number().int().nonnegative(), status: z.string(), current: jobPartiesSnapshotV1.nullable(),
  /** Identities behind `current`, so an editor can reload its draft from the saved binding. */
  currentIds: z.object({ bindingId: uuid, customerId: uuid, payingPartyId: uuid, siteId: uuid }).nullable(),
  customers: z.array(z.object({ id: uuid, revisionId: uuid, revision: z.number().int().positive(), customer: customerV1 })),
  sites: z.array(z.object({ id: uuid, revisionId: uuid, site: siteV1, matchKey: z.string() })),
  recognition: z.array(z.object({ jobId: uuid, status: z.string(), startedAt: z.string().nullable(), endedAt: z.string().nullable() })),
  /** DF-9: which listed customer was saved with which listed site on another of the firm's jobs. Only ids already in `customers` and `sites`. */
  pairs: z.array(z.object({ customerId: uuid, siteId: uuid })).prefault([]),
  realExternalActions: z.literal(0),
});
export const jobPartiesImportV1 = z.object({ version: z.literal("job-parties-import.v1"), commandId: uuid, expectedBindingId: uuid });
export const jobPartiesCommandResultV1 = z.object({ version: z.literal("job-parties-command-result.v1"), environment: z.literal("synthetic_demo"),
  commandId: uuid, id: uuid, revisionId: uuid.optional(), revision: z.number().int().nonnegative().optional(), reused: z.boolean().optional(), realExternalActions: z.literal(0),
}).strict();
export const jobPartiesImportResultV1 = z.object({ version: z.literal("job-parties-import-result.v1"), environment: z.literal("synthetic_demo"),
  jobId: uuid, baselineId: uuid, sourceJobId: uuid, sourceBindingId: uuid, realExternalActions: z.literal(0),
  acceptedNetValuePence: z.number().int().nonnegative().max(1_000_000_000_000), recoveryCapPence: z.number().int().nonnegative().max(1_000_000_000_000),
  provenance: z.literal("imported"), lifecyclePoint: z.literal("live"), billing: z.literal("none"), historicFeesCreated: z.literal(0),
  lineageStrength: z.literal("builder_attested_weaker"), lineageLabel: z.string(),
}).strict();
export const jobPartiesListV1 = z.object({ version: z.literal("job-parties-list.v1"), environment: z.literal("synthetic_demo"),
  jobs: z.array(z.object({ id: uuid, title: z.string(), status: z.enum(["draft","quoting","accepted","live","invoiced","paid","lost"]), revision: z.number().int().nonnegative(), customerLabel: z.string(), siteLabel: z.string() })),
});

export function partiesFieldErrors(issues: ReadonlyArray<{ path: readonly PropertyKey[] }>): Array<{ field: string; message: string }> {
  const labels: Record<string, string> = { name: "Customer name", type: "Customer type", email: "Practice email (.invalid only)", phone: "Phone", companyNumber: "Company number", addressLines: "Site address (one to four lines)", town: "Town", unit: "Unit or flat", uprn: "UPRN", reason: "Correction reason" };
  const fields = [...new Set(issues.map(issue => String(issue.path.find(part => part === "postcode" || Object.hasOwn(labels, String(part))) ?? "form")))].slice(0, 12);
  return fields.map(field => ({ field, message: field === "postcode" ? "Check UK postcode. Use a valid-format practice postcode, such as SW1A 1AA. Nothing was saved." : `Check ${labels[field] ?? "customer and site details"}. Nothing was saved.` }));
}

type PartiesWorkspace = z.infer<typeof jobPartiesWorkspaceV1>;
/** Name for matching only: case, character width, full stops, apostrophes, a leading title and spacing don't make a different person. */
export function partyMatchName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[.,'’]/gu, "").trim().replace(/\s+/gu, " ").replace(/^(?:mr|mrs|ms|miss|dr) /u, "");
}
const matchPostcode = (value: string) => value.normalize("NFKC").toUpperCase().replace(/\s+/gu, "");
const matchEmail = (value: string | undefined) => (value ?? "").normalize("NFKC").trim().toLowerCase();
function matchPhone(value: string | undefined): string {
  const trimmed = (value ?? "").normalize("NFKC").trim();
  if (!trimmed) return "";
  const plus = /^\(?\+/u.test(trimmed);
  const digits = trimmed.replace(/\D/gu, "");
  const local = plus && digits.startsWith("440") ? `0${digits.slice(3)}`
    : plus && digits.startsWith("44") ? `0${digits.slice(2)}`
    : !plus && digits.startsWith("00440") ? `0${digits.slice(5)}`
    : !plus && digits.startsWith("0044") ? `0${digits.slice(4)}`
    : digits;
  return local.length >= 3 ? local : "";
}
/**
 * DF-9 "same customer?": customers the firm already saved whose phone or email matches the draft (with or without a
 * saved site), or whose name matches the draft and whose saved site has the draft's postcode (or, while no postcode is
 * typed yet, the same first address line). It only proposes; the builder must say yes before anything is reused. The
 * job's own saved customer is never proposed again.
 */
export function sameCustomerProposals(view: Pick<PartiesWorkspace, "customers" | "sites" | "pairs" | "currentIds">,
  draft: { name: string; postcode: string; addressLine: string; unit: string; moreLines?: readonly string[]; town?: string; uprn?: string; email?: string; phone?: string }) {
  const name = partyMatchName(draft.name), postcode = matchPostcode(draft.postcode), line = normalized(draft.addressLine);
  const email = matchEmail(draft.email), phone = matchPhone(draft.phone);
  if ((!name || (!postcode && !line)) && !email && !phone) return [];
  const contactMatches = (customer: PartiesWorkspace["customers"][number]) =>
    (!!email && matchEmail(customer.customer.email) === email) || (!!phone && matchPhone(customer.customer.phone) === phone);
  const out: Array<{ customer: PartiesWorkspace["customers"][number]; site: PartiesWorkspace["sites"][number] | null; sameUnit: boolean }> = [];
  const seen = new Set<string>(), matchedCustomers = new Set<string>();
  const lines = (list: readonly string[]) => list.map(normalized).filter(Boolean).join("\n");
  for (const pair of view.pairs) {
    const customer = view.customers.find(c => c.id === pair.customerId), site = view.sites.find(s => s.id === pair.siteId);
    if (!customer || !site || customer.id === view.currentIds?.customerId || seen.has(`${customer.id}|${site.id}`)) continue;
    const byName = !!name && partyMatchName(customer.customer.name) === name;
    const byContact = contactMatches(customer);
    if (!byName && !byContact) continue;
    const placeMatches = postcode ? matchPostcode(site.site.postcode) === postcode : !!line && normalized(site.site.addressLines[0] ?? "") === line;
    if (!placeMatches) continue;
    seen.add(`${customer.id}|${site.id}`);
    matchedCustomers.add(customer.id);
    // The saved place is offered for reuse only when every address field matches exactly once normalised: flat or
    // unit, every address line, town, postcode and property reference. Otherwise a yes reuses the customer only and the
    // typed place is saved as a new one, so a yes never replaces anything the builder typed.
    // The first address line is compared on its own and must not be blank, so a street typed only under "more lines"
    // never lines up with a saved first line (Q151 follow-up P3-5).
    const first = normalized(draft.addressLine);
    const samePlace = first !== "" && first === normalized(site.site.addressLines[0] ?? "")
      && lines(draft.moreLines ?? []) === lines(site.site.addressLines.slice(1))
      && normalized(draft.town ?? "") === normalized(site.site.town) && matchPostcode(draft.postcode) === matchPostcode(site.site.postcode)
      && normalized(draft.uprn ?? "") === normalized(site.site.uprn ?? "");
    out.push({ customer, site, sameUnit: samePlace && normalized(site.site.unit ?? "") === normalized(draft.unit) });
  }
  if (email || phone) {
    for (const customer of view.customers) {
      if (customer.id === view.currentIds?.customerId || matchedCustomers.has(customer.id) || !contactMatches(customer)) continue;
      matchedCustomers.add(customer.id);
      out.push({ customer, site: null, sameUnit: false });
    }
  }
  return out;
}
