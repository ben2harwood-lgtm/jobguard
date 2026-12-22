/** One extra's story in six steps, saying only what the claim record holds (DB-E7). */
import { stages, type Stage } from "../model";

export type ClaimRecord = Readonly<{
  jobId: string; extraId: string;
  order: { currentRevision: { reference: string; lines: ReadonlyArray<{ rateCode: string; quantity: string; unit: string }> } };
  origin: { description: string; raisedAt: string; photoEvidenceId: string | null; residentConfirmationEvidenceId: string | null };
  pricing: ReadonlyArray<{ netPence: number | null; recordedAt: string }>;
  entitlement: { current: { validDecision: { outcome: string; decidedAt: string } | null } };
  requests: ReadonlyArray<{ status: string; netPence: number | null; openedAt: string; outcome: { kind: string; reasonCode: string | null; recordedAt: string } | null }>;
  billing: { exportLine: { exportedAt: string } | null; invoiceLines: ReadonlyArray<{ invoiceNumber: string; rejected: boolean; paidNet: Exact; balance: Exact }> };
  history: ReadonlyArray<{ at: string; kind: string; detail: Record<string, unknown> }>;
}>;
type Exact = { numerator: string; denominator: string };
export type Step = Readonly<{ stage: Stage; mark: "done" | "now" | "next" | "stopped"; at: string | null; text: string }>;

const reasonWords: Record<string, string> = { not_agreed: "Not agreed", price_too_high: "Price too high", quantity_disputed: "Quantity is wrong", included_in_rate: "Already in the rate",
  already_on_order: "Already on the order", insufficient_evidence: "Not enough evidence", not_authorised_work: "Not authorised", not_done: "Not done", raised_in_error: "Raised in error",
  resident_cancelled: "Resident cancelled" };
const decisionWords: Record<string, string> = { additional: "Recorded as additional work.", included_in_order: "Recorded as included in the order.",
  included_in_rate: "Recorded as included in the rate.", unclear: "Recorded as not clear yet." };
const sign = (value: Exact) => { const n = BigInt(value.numerator) * BigInt(value.denominator); return n > 0n ? 1 : n < 0n ? -1 : 0; };

export function story(record: ClaimRecord, pounds: (pence: number) => string): Step[] {
  const { origin, pricing, billing } = record;
  const price = pricing.at(-1), decision = record.entitlement.current.validDecision, request = record.requests.at(-1);
  const event = (kind: string) => [...record.history].reverse().find(h => h.kind === "event" && h.detail.kind === kind && h.detail.reversedByUnlink !== true);
  const reason = (code: unknown) => typeof code === "string" && reasonWords[code] ? ` ${reasonWords[code]}.` : "";
  const invoices = billing.invoiceLines.filter(line => !line.rejected);
  // `balance` is what is still owed on a line (billed less credits and payments), so paid means nothing owed and money received.
  const paid = invoices.length > 0 && invoices.every(line => sign(line.balance) === 0) && invoices.some(line => sign(line.paidNet) > 0);
  const refusedAtBilling = invoices.length === 0 && billing.invoiceLines.length > 0;

  const done: Partial<Record<Stage, { at: string | null; text: string }>> = {
    Capture: { at: origin.raisedAt, text: origin.photoEvidenceId ? origin.residentConfirmationEvidenceId ? "Logged with a photo and the resident's yes." : "Logged with a photo." : "Logged." },
    ...(price && price.netPence !== null ? { Price: { at: price.recordedAt, text: `Priced at ${pounds(price.netPence)}.` } } : {}),
    ...(decision ? { Check: { at: decision.decidedAt, text: decisionWords[decision.outcome] ?? "A check decision is recorded." } } : {}),
    ...(request?.status === "approved" ? { Decide: { at: request.outcome?.recordedAt ?? null, text: "Approved." } } : {}),
    ...(invoices.length ? { Bill: { at: null, text: `Invoiced on ${[...new Set(invoices.map(line => line.invoiceNumber))].join(", ")}.` } } : {}),
    ...(paid ? { Prove: { at: null, text: "Paid." } } : {}),
  };
  const waiting: Record<Stage, string> = {
    Capture: "Not logged yet.", Price: "No price yet.", Check: "No check decision recorded.",
    Decide: request?.status === "pending" ? "Waiting for approval." : "Not sent for approval yet.",
    Bill: refusedAtBilling ? "Rejected at billing." : billing.exportLine ? "Sent to billing. No invoice recorded yet." : "Not sent to billing yet.",
    Prove: invoices.some(line => sign(line.paidNet) > 0) ? "Part paid." : "No payment recorded yet.",
  };

  const withdrawn = event("withdrawn"), duplicate = event("duplicate"), rejected = request?.status === "rejected" ? request : null;
  const stop = withdrawn ? { at: withdrawn.at, text: `Withdrawn.${reason(withdrawn.detail.reasonCode)}` }
    : duplicate ? { at: duplicate.at, text: "Marked as a duplicate." }
    : rejected ? { at: rejected.outcome?.recordedAt ?? null, text: `Not approved.${reason(rejected.outcome?.reasonCode)}` } : null;
  // The furthest thing on record: a step before it that has no record of its own was not needed, not still to come.
  const reached = stages.reduce((last, stage, index) => done[stage] ? index : last, 0);
  if (stop) return [...stages.slice(0, reached + 1).filter(stage => done[stage]).map(stage => ({ stage, mark: "done" as const, ...done[stage]! })),
    { stage: "Decide" as const, mark: "stopped" as const, ...stop }];
  let current = false;
  return stages.map((stage, index) => {
    const recorded = done[stage];
    if (recorded) return { stage, mark: "done" as const, ...recorded };
    if (index < reached) return { stage, mark: "done" as const, at: null, text: waiting[stage] };
    const mark = current ? "next" as const : "now" as const;
    current = true;
    return { stage, mark, at: null, text: waiting[stage] };
  });
}
