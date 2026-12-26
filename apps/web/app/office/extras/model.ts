import type { ExtraWorkAction, extraWorkStatesV1 } from "@jobguard/core";

export type ExtraState = typeof extraWorkStatesV1[number];
export const stages = ["Capture", "Price", "Check", "Decide", "Bill", "Prove"] as const;
export type Stage = typeof stages[number];

/** Every work-list state in one of the six stages; null is "finished without a bill", listed but not counted. A new state fails the type check. */
export const stageOf: Readonly<Record<ExtraState, Stage | null>> = {
  waiting_for_evidence: "Capture",
  waiting_for_pricing: "Price",
  waiting_for_entitlement_decision: "Check", held_unclear: "Check", duplicate_resolution_required: "Check",
  priced_not_submitted: "Decide", waiting_for_contractor_approval: "Decide", waiting_for_client_approval: "Decide",
  approved_not_exported: "Bill", exported_not_billed: "Bill",
  billed_not_paid: "Prove", part_paid: "Prove",
  included_withdraw: null, rejected: null,
};

export const nextStepWords: Readonly<Record<ExtraWorkAction, string>> = {
  add_evidence: "Waiting for a photo", price: "Surveyor to price", revise: "Surveyor to price again", correct_price: "Surveyor to price again",
  decide_entitlement: "Surveyor to check", obtain_instruction: "Ask the client", resolve_duplicate: "Possible duplicate", submit: "Ready to submit",
  approve_or_reject: "Supervisor to decide", client_approve_or_reject: "With the client", withdraw: "To withdraw", export: "Finance to bill",
  chase_billing: "Sent, not billed yet", chase_payment: "Waiting for payment", chase_balance: "Part paid",
};
export const closedWords = { withdrawn: "Withdrawn", duplicate: "Duplicate", paid: "Paid", credited_in_full: "Credited in full", billing_rejected: "Rejected at billing" } as const;

export type Exact = Readonly<{ numerator: string; denominator: string }>;
export type ExtraRow = Readonly<{ jobId: string; extraId: string; description: string; orderReference: string; raisedAt: string }> & Readonly<
  { open?: true; state: ExtraState; nextAction: ExtraWorkAction; ownerRoles?: readonly string[]; balance?: Exact | null; onClientOrder?: boolean }
  | { open: false; closedReason: keyof typeof closedWords }>;

/** "approve_or_reject" belongs to whoever the chain names next, not always a supervisor. */
export function nextStep(row: ExtraRow): string {
  if (row.open === false) return closedWords[row.closedReason];
  if (row.nextAction === "approve_or_reject" && row.ownerRoles?.length && !row.ownerRoles.includes("supervisor"))
    return `${row.ownerRoles[0]!.replaceAll("_", " ").replace(/^./u, c => c.toUpperCase())} to decide`;
  return nextStepWords[row.nextAction];
}
/** An extra already on the client's order is never billed as an extra (extra-commercial-reads-v1, #1661), so Bill leaves it out. */
export const inStage = (row: ExtraRow, stage: Stage) => row.open !== false && stageOf[row.state] === stage && !(stage === "Bill" && row.onClientOrder === true);
export const stageCounts = (rows: readonly ExtraRow[]) =>
  Object.fromEntries(stages.map(stage => [stage, rows.filter(row => inStage(row, stage)).length])) as Record<Stage, number>;
/** `/office/extras?stage=bill` opens one stage; anything else opens them all. */
export const stageFrom = (value: unknown): Stage | null => stages.find(stage => stage.toLowerCase() === value) ?? null;
export const oldestFirst = (rows: readonly ExtraRow[]) => [...rows].sort((a, b) => Date.parse(a.raisedAt) - Date.parse(b.raisedAt));
