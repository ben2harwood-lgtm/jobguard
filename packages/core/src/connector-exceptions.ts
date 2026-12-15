import { z } from "zod";

/** EP-D6 connector exceptions screen (docs/contracts/connector-exceptions-v1.md; v2 read and inbound ack from EP-D6b). Made-up data only. */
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
const fixtureRef = z.string().regex(/^fixture:[a-z0-9_-]{1,112}$/);
const deliveryProblem = z.enum(["dead_letter", "cancelled", "outcome_unknown", "executing_stuck", "authorization_revoked", "authorization_expired"]);
/** Closed refusal reasons (migration 0795). A new reason is a migration and a new label below. */
export const connectorRefusalReasons = ["SIGNATURE_INVALID", "AUTHORITY_MISMATCH", "MALFORMED_BODY", "SCHEMA_INVALID", "CAPABILITY_NOT_LISTED", "CONNECTION_INACTIVE", "INTAKE_REFUSED"] as const;
export type ConnectorRefusalReason = typeof connectorRefusalReasons[number];
export const connectorRefusalTransports = ["push_webhook", "push_api", "machine"] as const;
/** What a transport records after the credential read: no body, no free text (docs/planning/enterprise-r1-d6b-refused-intake-plan.md). */
export const connectorRefusalRecordV1 = z.object({
  transport: z.enum(connectorRefusalTransports), reason: z.enum(connectorRefusalReasons),
  event_id: fixtureRef.nullable().optional(), body_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  body_bytes: z.number().int().min(0).max(1048576).nullable().optional(),
}).strict();
export type ConnectorRefusalRecordV1 = z.infer<typeof connectorRefusalRecordV1>;

export const connectorExceptionsV2 = z.object({
  version: z.literal("connector-exceptions.v2"), environment: z.literal("synthetic_demo"),
  sync: list(z.object({ bindingId: uuid, namespace: ref, expiresAt: z.string(), revokedAt: z.string().nullable(),
    lastEvent: z.object({ eventId: ref, kind: ref, receivedAt: z.string() }).strict().nullable() }).strict()),
  staged: list(z.object({ bindingId: uuid, namespace: ref, eventId: ref, kind: z.enum(["work_order", "materials_issue"]), subject: ref,
    revision: z.number().int().positive(), receivedAt: z.string() }).strict()),
  billingHeld: list(z.object({ bindingId: uuid, namespace: ref, eventId: ref, status: ref.nullable(), receivedAt: z.string(), hold: z.literal("BILLING_COMPOSITION_REQUIRED") }).strict()),
  quarantine: list(z.object({ quarantineId: uuid, jobId: uuid, contractId: uuid, factId: uuid, reason: ref, recordedAt: z.string() }).strict()),
  deliveries: list(z.object({ deliveryId: uuid, jobId: uuid, batchId: uuid, status: ref, problem: deliveryProblem,
    nextStep: z.enum(["reconcile", "approve_again"]), updatedAt: z.string() }).strict()),
  cleared: list(z.object({ ackId: uuid, kind: z.enum(["quarantine", "delivery", "inbound_rejection"]), target: uuid.nullable(),
    namespace: ref.nullable(), eventId: ref.nullable(), clearedProblem: deliveryProblem.nullable(), actorMembershipId: uuid, recordedAt: z.string() }).strict()),
  refusedIntake: z.object({ count: z.number().int().nonnegative(), more: z.boolean(),
    overflow: z.array(z.object({ bindingId: uuid, day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.enum(connectorRefusalReasons), count: z.number().int().positive() }).strict()).max(20),
    rows: z.array(z.object({ bindingId: uuid, transport: z.enum(connectorRefusalTransports), reason: z.enum(connectorRefusalReasons), eventId: ref.nullable(), receivedAt: z.string() }).strict()).max(20),
  }).strict().nullable(),
  inboundRejected: list(z.object({ bindingId: uuid, namespace: ref, eventId: ref, subject: ref, revision: z.number().int().positive(), receivedAt: z.string() }).strict()),
}).strict();
export type ConnectorExceptionsV2 = z.infer<typeof connectorExceptionsV2>;

/** Acknowledge one rejected inbound delivery report, keyed by (namespace, event id): connector input events have no uuid. */
export const connectorExceptionInboundAckV1 = z.object({
  version: z.literal("connector-exception-inbound-ack.v1"), commandId: uuid, namespace: fixtureRef, eventId: fixtureRef,
  reason: z.string().min(1).max(500).refine(s => s.trim().length > 0),
}).strict();
export type ConnectorExceptionInboundAckV1 = z.infer<typeof connectorExceptionInboundAckV1>;
export const connectorExceptionInboundAckResultV1 = z.object({
  version: z.literal("connector-exception-inbound-ack.v1"), ackId: uuid, namespace: fixtureRef, eventId: fixtureRef, recordedAt: z.string(), replayed: z.boolean(),
}).strict();

/** One plain sentence and a next step for each refusal reason. */
const refusalLabels: Record<ConnectorRefusalReason, string> = {
  SIGNATURE_INVALID: "The sender's signing key doesn't match. Check which key the sender is using.",
  AUTHORITY_MISMATCH: "The machine connection signed for a different company, environment or contract. Check the connection's settings.",
  MALFORMED_BODY: "The sender's message wasn't readable text. Ask the sender to check their export.",
  SCHEMA_INVALID: "The sender's message wasn't in the agreed format. Ask the sender to check their export version.",
  CAPABILITY_NOT_LISTED: "The machine connection sent a kind of record it isn't allowed to send. Check the connection's capabilities.",
  CONNECTION_INACTIVE: "The connection is revoked, disconnected or expired. Renew it or tell the sender to stop.",
  INTAKE_REFUSED: "Complete Works refused to store this record, usually because the sender reused an event id or revision number. Ask the sender to send the next revision.",
};
export function connectorRefusalLabel(reason: ConnectorRefusalReason): string { return refusalLabels[reason]; }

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
