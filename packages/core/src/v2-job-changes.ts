import { z } from "zod";
import { MAX_MONEY_PENCE, money, moneyFromBigInt } from "./money.js";

const id = z.guid();
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const gbp = z.strictObject({ pence: z.int().min(-MAX_MONEY_PENCE).max(MAX_MONEY_PENCE), currency: z.literal("GBP") });
const totals = { net: gbp, vat: gbp };
const quoteLine = z.strictObject({
  scopeItemId: id, description: z.string(), quantity: z.string(), unit: z.string(), net: gbp,
});
const quote = z.strictObject({
  documentId: id, revisionId: id, documentVersion: z.int().positive(), contentHash: hash,
  lines: z.array(quoteLine).min(1), ...totals,
});
const bill = z.strictObject({
  kind: z.enum(["final_account_draft", "issued_invoice"]), revisionId: id, sourceHash: hash, ...totals,
  invoice: z.strictObject({ id, number: z.string().min(1) }).nullable(),
});
const approval = z.strictObject({ approvalId: id, revisionId: id, revisionHash: hash });
const difference = z.strictObject({
  variationId: id, scopeItemId: id, description: z.string(),
  kind: z.enum(["extra", "omission", "quantity_change", "price_change", "credit"]),
  requestedBy: z.enum(["builder_capture", "customer", "crew_report"]),
  evidence: z.strictObject({ photoIds: z.array(id), captureIds: z.array(id) }),
  approval: z.union([approval, z.literal("pending"), z.literal("declined")]),
  amount: gbp.nullable(), inBill: z.boolean(),
});
const base = { version: z.literal("job-changes.v1"), jobId: id };
const account = z.strictObject({
  ...base, state: z.enum(["ready", "awaiting_bill"]), acceptedQuote: quote, latestBill: bill.nullable(),
  differences: z.array(difference), netChange: gbp.nullable(),
  stages: z.array(z.strictObject({ kind: z.enum(["deposit", "stage"]), stageIndex: z.int().nonnegative(), amountDue: gbp })),
  payments: z.array(z.strictObject({ id, amount: gbp, paidOn: z.iso.date(), reversalId: id.nullable() })),
  credits: z.array(z.strictObject({ id, number: z.string(), net: gbp.nullable(), vat: gbp.nullable(), total: gbp })),
});
export const jobChangesV1 = z.union([
  z.strictObject({ ...base, state: z.enum(["held", "awaiting_acceptance"]) }), account,
]);
export type JobChanges = z.infer<typeof jobChangesV1>;
type Account = z.infer<typeof account>;
export type ChangeSources = {
  jobId: string;
  accepted: { documentId: string; revisionId: string; documentVersion: number; contentHash: string;
    netPence: number; taxPence: number; lines: Array<Omit<z.infer<typeof quoteLine>, "net"> & { netPence: number }> };
  bill: { revisionId: string; sourceHash: string; baselineId: string; net: string; vat: string;
    invoiceId: string | null; invoiceNumber: string | null; invoiceNet: string | null; invoiceVat: string | null;
    invoiceHash: string | null } | null;
  lines: Array<{ kind: string; scopeId: string; sourceId: string; revisionId: string | null; approvalId: string | null; net: string }>;
  variations: Array<{ variationId: string; scopeItemId: string; description: string; origin: string;
    revisionId: string | null; revisionHash: string | null; approvalId: string | null; declined: boolean;
    existing: boolean; hasParent: boolean; sameRate: boolean; amount: string | null; photoIds: string[]; captureIds: string[] }>;
  stages: Array<{ kind: "deposit" | "stage"; stageIndex: number; amount: string }>;
  payments: Array<{ id: string; amount: string; paidOn: string; reversalId: string | null }>;
  credits: Array<{ id: string; number: string; net: string | null; vat: string | null; total: string }>;
};

const stored = (pence: string) => moneyFromBigInt(BigInt(pence));
function change(row: ChangeSources["variations"][number], inBill: boolean): Account["differences"][number] {
  const amount = row.amount === null ? null : stored(row.amount);
  // Variations store signed deltas, never replacement line totals. A change at the
  // original unit and rate changes quantity. A reduction linked to earlier
  // work is an omission, including a new line with a lineage parent.
  const negative = amount !== null && amount.pence < 0;
  return {
    variationId: row.variationId, scopeItemId: row.scopeItemId, description: row.description, amount, inBill,
    kind: negative ? (row.existing || row.hasParent ? "omission" : "credit") :
      !row.existing ? "extra" : row.sameRate ? "quantity_change" : "price_change",
    requestedBy: row.origin === "site_user" ? "crew_report" : row.origin === "client_instruction" ? "customer" : "builder_capture",
    evidence: { photoIds: row.photoIds, captureIds: row.captureIds },
    approval: row.approvalId && row.revisionId && row.revisionHash
      ? { approvalId: row.approvalId, revisionId: row.revisionId, revisionHash: row.revisionHash }
      : row.declined ? "declined" : "pending",
  };
}

/** Reconcile the frozen lines independently of both document totals. Only the
 * approval actually named by a bill can put a revision inside it. */
export function jobChanges(input: ChangeSources): JobChanges {
  const { jobId, accepted, bill, variations } = input;
  const header = { version: "job-changes.v1" as const, jobId };
  const held = { ...header, state: "held" as const };
  const baseline = new Map(accepted.lines.map(line => [line.scopeItemId, line.netPence]));
  const net = BigInt(accepted.netPence);
  if (baseline.size !== accepted.lines.length ||
    accepted.lines.reduce((sum, line) => sum + BigInt(line.netPence), 0n) !== net) return held;
  const approved = new Map(variations.filter(row => row.approvalId).map(row => [row.approvalId, row]));
  const billed = new Set<string>();
  const seen = new Set<string>();
  let delta = 0n;
  for (const line of input.lines) {
    if (line.kind === "baseline") {
      if (line.revisionId !== accepted.revisionId || String(baseline.get(line.scopeId)) !== line.net) return held;
      baseline.delete(line.scopeId);
    } else {
      const row = approved.get(line.approvalId);
      if (line.kind !== "variation" || !row?.approvalId || !row.revisionHash || row.declined ||
        row.revisionId !== line.sourceId || line.revisionId !== row.revisionId || row.scopeItemId !== line.scopeId ||
        row.amount !== line.net || seen.has(row.variationId)) return held;
      billed.add(row.approvalId);
      seen.add(row.variationId);
      delta += BigInt(line.net);
    }
  }
  if (bill && (baseline.size || bill.baselineId !== accepted.documentId || net + delta !== BigInt(bill.net) ||
    (bill.invoiceId && (bill.invoiceHash !== bill.sourceHash || bill.invoiceNet !== bill.net || bill.invoiceVat !== bill.vat)))) return held;
  if (!bill && input.lines.length) return held;
  return account.parse({
    ...header, state: bill ? "ready" : "awaiting_bill",
    acceptedQuote: {
      documentId: accepted.documentId, revisionId: accepted.revisionId, documentVersion: accepted.documentVersion,
      contentHash: accepted.contentHash, net: money(accepted.netPence), vat: money(accepted.taxPence),
      lines: accepted.lines.map(({ netPence, ...line }) => ({ ...line, net: money(netPence) })),
    },
    latestBill: bill && { kind: bill.invoiceId ? "issued_invoice" : "final_account_draft",
      revisionId: bill.revisionId, sourceHash: bill.sourceHash, net: stored(bill.net), vat: stored(bill.vat),
      invoice: bill.invoiceId ? { id: bill.invoiceId, number: bill.invoiceNumber } : null },
    differences: variations.map(row => change(row, row.approvalId !== null && billed.has(row.approvalId))),
    netChange: bill ? moneyFromBigInt(delta) : null,
    stages: input.stages.map(({ amount, ...row }) => ({ ...row, amountDue: stored(amount) })),
    payments: input.payments.map(row => ({ ...row, amount: stored(row.amount) })),
    credits: input.credits.map(row => ({ ...row, net: row.net === null ? null : stored(row.net),
      vat: row.vat === null ? null : stored(row.vat), total: stored(row.total) })),
  });
}
