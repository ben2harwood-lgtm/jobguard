import { z } from "zod";

/** EP-D6 connector exceptions screen (docs/contracts/connector-exceptions-v1.md). Made-up data only. */
export const connectorExceptionErrorCodes = ["NOT_FOUND", "UNAUTHENTICATED", "MODE_FORBIDDEN", "INVALID_COMMAND", "COMMAND_CONFLICT", "ALREADY_CLEARED", "DATABASE_UNAVAILABLE"] as const;
export type ConnectorExceptionErrorCode = typeof connectorExceptionErrorCodes[number];
export class ConnectorExceptionError extends Error {
  constructor(readonly code: ConnectorExceptionErrorCode, options?: { cause?: unknown }) { super(code, options); }
}
export function connectorExceptionHttpStatus(code: ConnectorExceptionErrorCode): number {
  return code === "UNAUTHENTICATED" ? 401 : code === "NOT_FOUND" ? 404 : code === "MODE_FORBIDDEN" ? 403
    : code === "COMMAND_CONFLICT" || code === "ALREADY_CLEARED" ? 409 : code === "DATABASE_UNAVAILABLE" ? 503 : 422;
}
export const connectorExceptionFailureV1 = z.object({ version: z.literal("connector-exception-error.v1"), code: z.enum(connectorExceptionErrorCodes), recoverable: z.boolean() }).strict();

const uuid = z.guid({ error: "Invalid uuid" });
/** The reason is checked here and in the database; only its SHA-256 and length are ever stored. */
export const connectorExceptionAckV1 = z.object({
  version: z.literal("connector-exception-ack.v1"), commandId: uuid, kind: z.enum(["quarantine", "delivery"]), target: uuid,
  reason: z.string().min(1).max(500).refine(s => s.trim().length > 0),
}).strict();
export type ConnectorExceptionAckV1 = z.infer<typeof connectorExceptionAckV1>;
export const connectorExceptionAckResultV1 = z.object({
  version: z.literal("connector-exception-ack.v1"), ackId: uuid, kind: z.enum(["quarantine", "delivery"]), target: uuid, recordedAt: z.string(), replayed: z.boolean(),
}).strict();

const ref = z.string().min(1).max(200);
const list = <T extends z.ZodType>(row: T) => z.object({ count: z.number().int().nonnegative(), more: z.boolean(), rows: z.array(row).max(20) }).strict().nullable();
export const connectorExceptionsV1 = z.object({
  version: z.literal("connector-exceptions.v1"), environment: z.literal("synthetic_demo"),
  sync: list(z.object({ bindingId: uuid, namespace: ref, expiresAt: z.string(), revokedAt: z.string().nullable(),
    lastEvent: z.object({ eventId: ref, kind: ref, receivedAt: z.string() }).strict().nullable() }).strict()),
  staged: list(z.object({ bindingId: uuid, namespace: ref, eventId: ref, kind: z.enum(["work_order", "materials_issue"]), subject: ref,
    revision: z.number().int().positive(), receivedAt: z.string() }).strict()),
  billingHeld: list(z.object({ bindingId: uuid, namespace: ref, eventId: ref, status: ref.nullable(), receivedAt: z.string(), hold: z.literal("BILLING_COMPOSITION_REQUIRED") }).strict()),
  quarantine: list(z.object({ quarantineId: uuid, jobId: uuid, contractId: uuid, factId: uuid, reason: ref, recordedAt: z.string() }).strict()),
  deliveries: list(z.object({ deliveryId: uuid, jobId: uuid, batchId: uuid, status: ref,
    problem: z.enum(["dead_letter", "cancelled", "outcome_unknown", "executing_stuck", "authorization_revoked", "authorization_expired"]),
    nextStep: z.enum(["reconcile", "approve_again"]), updatedAt: z.string() }).strict()),
  cleared: list(z.object({ ackId: uuid, kind: z.enum(["quarantine", "delivery"]), target: uuid,
    clearedProblem: z.enum(["dead_letter", "cancelled", "outcome_unknown", "executing_stuck", "authorization_revoked", "authorization_expired"]).nullable(),
    actorMembershipId: uuid, recordedAt: z.string() }).strict()),
  refusedIntake: z.literal("not_recorded"),
}).strict();
export type ConnectorExceptionsV1 = z.infer<typeof connectorExceptionsV1>;

/** Plain words for every quarantine reason written today. An unknown reason is shown as stored, never hidden. */
const quarantineLabels: Record<string, string> = {
  INVALID_COMPOSITION_OR_MATCH: "The invoice lines do not add up to the invoice, or a line does not match an exported line.",
  EXPORT_LINE_ALREADY_MATCHED: "This exported line is already matched to another invoice line.",
  INVOICE_REQUIRED: "A billing movement arrived before its invoice.",
  COMPOSITION_REQUIRED: "The invoice does not say which lines it is made of.",
  ORIGINAL_MOVEMENT_REQUIRED: "A credit or reversal names a movement that has not arrived.",
  MOVEMENT_IDENTITY_REQUIRED: "A payment reversal has no reconciliation reference.",
  LINE_DETAIL_REQUIRED: "A credit or rejection does not say which invoice lines it covers.",
};
export function connectorQuarantineLabel(reason: string): string {
  return quarantineLabels[reason] ?? `Held by the billing import: ${reason}`;
}
