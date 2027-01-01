import { z } from "zod";

/**
 * Q133: the VAT safety gate on a V2 invoice issue. JobGuard issues only the one case it handles: a VAT-registered
 * builder, a private customer, work on an existing home that is standard-rated at 20%, no retention, pounds only.
 * Everything else is refused with a plain reason and the draft is kept. It never decides a rate: it only refuses.
 * Q152: a builder who has recorded "not VAT-registered" issues net-only invoices (no VAT, no VAT number), in pounds,
 * with no retention; the standard-rate questions don't apply to them.
 */
export const V2_VAT_NUMBER = /^GB([0-9]{9}|[0-9]{12})$/u;

/** A GB VAT number as the builder typed it, with spaces dropped and the GB prefix added; null if it isn't one. */
export function normaliseVatNumber(input: string): string | null {
  const compact = input.replace(/\s+/gu, "").toUpperCase();
  const number = /^[0-9]+$/u.test(compact) ? `GB${compact}` : compact;
  return V2_VAT_NUMBER.test(number) ? number : null;
}

export const v2VatChecklistV1 = z.strictObject({
  version: z.literal("v2-vat-checklist.v1"),
  /** The VAT number the builder saw on the issue screen; it must be the firm's current number. */
  vatNumberShown: z.string().max(40),
  customer: z.enum(["private", "business", "landlord_or_developer"]),
  property: z.enum(["existing_home", "new_build", "empty_two_years", "conversion", "not_a_home"]),
  energySavingInstall: z.boolean(),
  retentionHeld: z.boolean(),
  /** PILOT-INVOICE (asked in the pilot only): work adapting a home for a disabled person (0%) or fitting mobility aids for
   * someone aged 60 or over (5%). The other questions already catch the other reduced and zero rates. */
  adaptationOrMobilityWork: z.boolean().optional(),
});
export type V2VatChecklist = z.infer<typeof v2VatChecklistV1>;

export type V2VatRegistration = { revision: number; registered: boolean; vatNumber: string | null } | null;

export const V2_VAT_REFUSALS = {
  VAT_NOT_REGISTERED: "Tell Complete Works whether you're VAT-registered before you issue an invoice. Your draft is kept.",
  VAT_NUMBER_CHANGED: "Your VAT number has changed since this screen was opened. Check the number and issue again. Your draft is kept.",
  VAT_REDUCED_RATE_WORK: "New builds, homes empty for two years or more, conversions and work on buildings that aren't homes can be 0% or 5% VAT. Complete Works only issues 20% invoices for now. Your draft is kept.",
  VAT_ENERGY_SAVING_WORK: "Installing insulation, solar panels, heat pumps, batteries or other energy-saving materials can be 0% or 5% VAT. Complete Works only issues 20% invoices for now. Your draft is kept.",
  VAT_BUSINESS_CUSTOMER: "For a business, landlord or developer customer the VAT reverse charge or CIS can apply. Complete Works only issues invoices to private customers for now. Your draft is kept.",
  VAT_ADAPTATION_OR_MOBILITY_WORK: "Adapting a home for a disabled person can be 0% VAT, and fitting mobility aids for someone aged 60 or over can be 5%. Complete Works only issues 20% invoices for now. Your draft is kept.",
  VAT_PILOT_QUESTION_UNANSWERED: "Say whether the work adapts the home for a disabled person or fits mobility aids for someone aged 60 or over. Your draft is kept.",
  VAT_RETENTION_HELD: "Retention money needs its own invoice and tax point. Complete Works can't issue invoices with retention yet. Your draft is kept.",
  VAT_NOT_GBP: "VAT invoices must be in pounds sterling. Your draft is kept.",
  VAT_RATE_NOT_STANDARD: "Complete Works only issues invoices at the standard 20% rate for now. Your draft is kept.",
  JOB_VAT_MODE_CHANGED: "This job's quote or invoices were made under your earlier VAT registration. Complete Works can't mix prices with and without VAT on one job. Nothing was issued.",
} as const;
export type V2VatRefusal = keyof typeof V2_VAT_REFUSALS;

export type V2VatDecision =
  /** vatNumber null: the builder isn't VAT-registered, so the invoice is net only (Q152). */
  | { allowed: true; vatNumber: string | null; registrationRevision: number }
  | { allowed: false; code: V2VatRefusal; reason: string };

/** The account being invoiced: only pounds at main's one standard-rate policy can be issued. */
export type V2VatAccount = { currency: string; taxPolicyVersion: string };
export const V2_STANDARD_TAX_POLICY = "candidate_m1_standard_v1";

export function v2VatGate(registration: V2VatRegistration, checklist: V2VatChecklist, account: V2VatAccount,
  options: { pilot?: boolean } = {}): V2VatDecision {
  const refuse = (code: V2VatRefusal): V2VatDecision => ({ allowed: false, code, reason: V2_VAT_REFUSALS[code] });
  const answers = v2VatChecklistV1.parse(checklist);
  if (!registration) return refuse("VAT_NOT_REGISTERED");
  // The screen showed the number the firm has now (none when not registered); a change since then is refused.
  if (normaliseVatNumber(answers.vatNumberShown) !== registration.vatNumber) return refuse("VAT_NUMBER_CHANGED");
  if (account.currency !== "GBP") return refuse("VAT_NOT_GBP");
  if (!registration.registered) {
    if (answers.retentionHeld) return refuse("VAT_RETENTION_HELD");
    return { allowed: true, vatNumber: null, registrationRevision: registration.revision };
  }
  if (registration.vatNumber === null || !V2_VAT_NUMBER.test(registration.vatNumber)) return refuse("VAT_NOT_REGISTERED");
  if (account.taxPolicyVersion !== V2_STANDARD_TAX_POLICY) return refuse("VAT_RATE_NOT_STANDARD");
  if (answers.customer !== "private") return refuse("VAT_BUSINESS_CUSTOMER");
  if (answers.property !== "existing_home") return refuse("VAT_REDUCED_RATE_WORK");
  if (answers.energySavingInstall) return refuse("VAT_ENERGY_SAVING_WORK");
  // PILOT-INVOICE: in the pilot the extra question must be answered; a yes is refused everywhere.
  if (options.pilot && answers.adaptationOrMobilityWork === undefined) return refuse("VAT_PILOT_QUESTION_UNANSWERED");
  if (answers.adaptationOrMobilityWork) return refuse("VAT_ADAPTATION_OR_MOBILITY_WORK");
  if (answers.retentionHeld) return refuse("VAT_RETENTION_HELD");
  return { allowed: true, vatNumber: registration.vatNumber, registrationRevision: registration.revision };
}
