import { z } from "zod";
const uuid = z.guid({ error: "Invalid uuid" });
const pence = z.number().int().min(0).max(1_000_000_000_000);

/** Parse user-entered pounds without binary-float multiplication or rounding. */
export function parseReceiptPounds(value: string): number | null {
  if (!/^\d{1,11}(?:\.\d{1,2})?$/u.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const result = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
  return result > 0n && result <= 1_000_000_000_000n ? Number(result) : null;
}

/** A calendar date, not an instant that Date.parse may silently normalise. */
export function isReceiptDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}
const receiptDate = z.string().refine(isReceiptDate, "Enter a valid calendar date");
export const practiceInvoiceIssueV1=z.object({version:z.literal("practice-customer-invoice.issue.v1"),commandId:uuid,finalAccountRevisionId:uuid,expectedSourceHash:z.string().regex(/^[a-f0-9]{64}$/u),recipient:z.email({ error: "Invalid email" }).regex(/@example\.invalid$/u),issuedOn:receiptDate}).strict();
export const practiceInvoiceV1=z.object({id:uuid,number:z.string(),issuedOn:z.string(),recipient:z.string(),pdfSha256:z.string().length(64),finalAccountRevisionId:uuid,sourceHash:z.string().length(64),netPence:pence,taxPence:pence,totalPence:pence,balancePence:pence,customerCreditPence:pence,paidPence:pence.optional(),creditedPence:pence.optional(),deductedPence:pence.optional(),delivery:z.enum(["simulated_delivery","not_sent"]),
 // PILOT-INVOICE (pilot only): who the invoice is to, from the copy frozen when it was issued.
 billTo:z.object({name:z.string(),email:z.string()}).optional(),
 /** PILOT-INVOICE (pilot only): false for an invoice issued before its copy was kept, so it has no PDF here. */
 copy:z.boolean().optional()});
// Q149B (Codex P1 at 27dc9f9e): the job's stage invoices with their unreversed receipts. Job-level payment labels add them
// to the final invoices; per-invoice screens ignore them. Optional: main has no stage invoices.
export const practiceStageInvoiceFactV1=z.object({id:uuid,number:z.string(),totalPence:pence,paidPence:pence,creditedPence:pence,balancePence:pence,customerCreditPence:pence,lastPaidOn:receiptDate.optional(),
 /** PILOT-INVOICE (pilot only): the stage or deposit invoice's own PDF and who it is to. */
 kind:z.enum(["deposit","stage"]).optional(),billTo:z.object({name:z.string(),email:z.string()}).optional(),
 /** PILOT-INVOICE (pilot only): false for an invoice issued before its copy was kept, so it has no PDF here. */
 copy:z.boolean().optional()});
export const practiceInvoiceResponseV1=z.object({version:z.literal(1),environment:z.literal("synthetic_demo"),jobId:uuid,invoices:z.array(practiceInvoiceV1),stageInvoices:z.array(practiceStageInvoiceFactV1).optional(),
 /** PILOT-INVOICE: present (true) only in the pilot, where invoices are real and nothing is sent by the app. */
 pilot:z.literal(true).optional()});
export type PracticeInvoiceResponse=z.infer<typeof practiceInvoiceResponseV1>;
export const practiceCreditPreviewV1=z.object({version:z.literal("practice-credit-note.preview.v1"),invoiceId:uuid,netPence:pence.positive(),reason:z.string().trim().min(3).max(240)}).strict();
export const practiceCreditIssueV1=z.object({version:z.literal("practice-credit-note.issue.v1"),commandId:uuid,invoiceId:uuid,netPence:pence.positive(),reason:z.string().trim().min(3).max(240),previewHash:z.string().regex(/^[a-f0-9]{64}$/u)}).strict();
export const practiceCreditNoteV1=z.object({id:uuid,number:z.string(),netPence:z.number().int().negative(),taxPence:z.number().int().nonpositive(),totalPence:z.number().int().negative(),reason:z.string(),pdfSha256:z.string().length(64),approvedAt:z.string(),sourceInvoiceHash:z.string().length(64)});
export const practiceCreditViewV1=z.object({version:z.literal(1),environment:z.literal("synthetic_demo"),jobId:uuid,invoice:practiceInvoiceV1,credits:z.array(practiceCreditNoteV1)});
export type PracticeCreditView=z.infer<typeof practiceCreditViewV1>;
export const practiceReceiptRecordV1=z.object({version:z.literal("practice-customer-receipt.record.v1"),commandId:uuid,invoiceId:uuid,paidOn:receiptDate,amountPence:pence.positive(),method:z.enum(["bank_transfer","cash","card_elsewhere","cheque","other"]),reference:z.string().trim().min(1).max(120)}).strict();
export const practiceReceiptReverseV1=z.object({version:z.literal("practice-customer-receipt.reverse.v1"),commandId:uuid,invoiceId:uuid,paymentId:uuid,reason:z.string().trim().min(3).max(240)}).strict();
export const practiceReceiptV1=z.object({id:uuid,paidOn:receiptDate,amountPence:pence.positive(),method:z.string(),reference:z.string(),recordedAt:z.string(),reversal:z.object({id:uuid,reason:z.string(),reversedAt:z.string()}).nullable()});
export const practiceReceiptViewV1=z.object({version:z.literal(1),environment:z.literal("synthetic_demo"),jobId:uuid,invoice:practiceInvoiceV1,receipts:z.array(practiceReceiptV1),eligibleRecoveryPrincipalPence:z.literal(0),baseCreditPence:z.literal(0)});
export type PracticeReceiptView=z.infer<typeof practiceReceiptViewV1>;
// PILOT-RECEIPTS (pilot only): a job's stage and deposit invoices with the payments the builder recorded against each.
// Money is in pence as decimal strings, as the stage-invoice read returns it.
const pencePlain=z.string().regex(/^\d{1,13}$/u);
export const pilotStageReceiptV1=z.object({id:uuid,paidOn:receiptDate,amountPence:pencePlain,method:z.string(),reference:z.string(),reversed:z.boolean(),reversalReason:z.string().optional()});
export const pilotStageReceiptsViewV1=z.object({stageInvoices:z.array(z.object({id:uuid,totalPence:pencePlain,paidPence:pencePlain,balancePence:pencePlain,receipts:z.array(pilotStageReceiptV1)}))});
export type PilotStageReceiptsView=z.infer<typeof pilotStageReceiptsViewV1>;
/** CREDIT-NOTE B (2373): a deposit or stage invoice's credit notes, what is left to credit, and whether the final is issued. */
export const pilotStageCreditV1=z.object({id:uuid,number:z.string(),issuedOn:receiptDate,reason:z.string(),netPence:pencePlain,taxPence:pencePlain,totalPence:pencePlain,
 /** Codex BC1/BA3 P2: a plain copy is kept (pilot only), so it has a PDF. */paper:z.boolean()});
export const pilotStageCreditsViewV1=z.object({stageInvoices:z.array(z.object({id:uuid,number:z.string(),vatNumber:z.string().nullable(),
 netPence:pencePlain,taxPence:pencePlain,totalPence:pencePlain,creditedNetPence:pencePlain,creditedTaxPence:pencePlain,
 balancePence:pencePlain,creditPence:pencePlain,
 /** Codex BC1/BA3 P2: false in the pilot for an invoice issued before its copy was kept: it can't be credited here. */creditable:z.boolean(),
 credits:z.array(pilotStageCreditV1)})),finalInvoice:z.object({id:uuid}).nullable()});
export type PilotStageCreditsView=z.infer<typeof pilotStageCreditsViewV1>;
export const pilotStageCreditPreviewV1=z.object({stageInvoiceId:uuid,invoiceNumber:z.string(),vatNumber:z.string().nullable(),
 netPence:pencePlain,taxPence:pencePlain,totalPence:pencePlain,leftNetPence:pencePlain});
export type PilotStageCreditPreview=z.infer<typeof pilotStageCreditPreviewV1>;
