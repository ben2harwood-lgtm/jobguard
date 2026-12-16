import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { parseConnectorEnvironment, type ConnectorEnvironment } from "@jobguard/config";
import { connectorRefusalRecordV1, type ConnectorRefusalReason, type ConnectorRefusalRecordV1 } from "@jobguard/core";

// Fictional transport profile only. No controller, socket, URL resolver or production switch.
export const SYNTHETIC_CONNECTOR_PROFILE = Object.freeze({ maxBytes: 16_384, skewSeconds: 300 });
const fixtureRef = z.string().max(120).regex(/^fixture:[a-z0-9_-]+$(?![\s\S])/u);
const base = {
  version: z.literal("connector-input.v1"),
  eventId: fixtureRef,
  subject: fixtureRef,
  revision: z.number().int().min(1).max(2_147_483_647),
};
export const connectorInputV1 = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("work_order"), document: fixtureRef }).strict(),
  z.object({ ...base, kind: z.literal("materials_issue"), document: fixtureRef }).strict(),
  z.object({ ...base, kind: z.literal("export_delivery"), outcome: z.enum(["received", "rejected"]) }).strict(),
  z.object({ ...base, kind: z.literal("billing_status"), status: z.enum(["billed", "paid", "reversed"]) }).strict(),
]);
export type ConnectorInput = z.infer<typeof connectorInputV1>;
const receiptV1 = z.object({
  version: z.literal("connector-receipt.v1"), eventId: fixtureRef,
  state: z.literal("staged"), domainEffects: z.literal(0),
}).strict();
export type ConnectorReceipt = z.infer<typeof receiptV1>;
/** A4c frozen intake interface: see docs/contracts/connector-intake-freeze-v1.md. */
export { receiptV1 as connectorReceiptV1 };
export class ConnectorInputError extends Error {
  readonly code = "CONNECTOR_INPUT_REFUSED";
  constructor() { super("Connector input refused"); this.name = "ConnectorInputError"; }
}

/** Secret bytes never appear in configuration, receipts, diagnostics or this module's logs.
 * Store resolves the CURRENT active key ring on every request; retiring a key takes effect
 * immediately, including duplicate requests. Production store/provisioning remains behind G5.
 */
export interface ConnectorSecretStore {
  read(ref: string): Promise<Readonly<{
    bindingId: string; databaseToken: string;
    signingKeys: Readonly<Record<string, Uint8Array>>;
  }>>;
}
export interface ConnectorIntake {
  stage(bindingId: string, databaseToken: string, input: ConnectorInput): Promise<ConnectorReceipt>;
}
/** EP-D6b, beside the frozen interfaces (not part of the A4c freeze). Records one refused attempt after the
 * credential read; the database re-checks the token and may record nothing. Never changes the sender's answer. */
/** EP-D6b (#1252 Codex P2): the longest a refused sender waits for its refusal to be noted. A note that throws,
 * stalls or never settles is dropped after this; the sender's answer is the same either way. */
export const REFUSAL_NOTE_BUDGET_MS = 250;
export async function boundedRefusalNote(note: () => Promise<void>, budgetMs = REFUSAL_NOTE_BUDGET_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, budgetMs); timer.unref?.(); });
  try { await Promise.race([Promise.resolve().then(note).catch(() => undefined), timeout]); }
  finally { clearTimeout(timer); }
}
/** EP-D6b: at most `capacity` refusal notes wait for their pool at once; past that a note is dropped, never queued,
 * so a refusal flood cannot pile up behind a small log pool (#1252 Codex P2, #1255 Neon LATER). A slot frees when
 * its note settles, whether it succeeded or failed. */
export class RefusalNoteCapacity {
  private pending = 0;
  constructor(readonly capacity = 32) {
    // #1269 LATER: a NaN, zero, negative or fractional capacity from config fails closed at start-up, never as "no limit".
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("REFUSAL_NOTE_CAPACITY_INVALID");
  }
  async run(write: () => Promise<void>): Promise<void> {
    if (this.pending >= this.capacity) return;
    this.pending++;
    try { await write(); } finally { this.pending--; }
  }
}
export interface ConnectorRefusalLog {
  note(bindingId: string, databaseToken: string, record: ConnectorRefusalRecordV1): Promise<void>;
}

/** Both webhook and API-push use the same authenticated raw-byte envelope. Channel is
 * signed, but excluded from source identity so a retry across channels cannot duplicate it.
 */
export class SyntheticConnectorInbound {
  private readonly config: ConnectorEnvironment;
  constructor(config: unknown, private readonly secrets: ConnectorSecretStore, private readonly intake: ConnectorIntake,
    private readonly now: () => number = Date.now, private readonly refusals?: ConnectorRefusalLog) {
    this.config = parseConnectorEnvironment(config);
  }

  async receive(channel: "webhook" | "api_push", headers: unknown, bytes: Uint8Array): Promise<ConnectorReceipt> {
    // Set only once the credential read has returned; refusals before it are never recorded.
    let known: { bindingId: string; databaseToken: string } | undefined;
    let reason: ConnectorRefusalReason | undefined;
    let verified: { eventId?: string; sha256: string; bytes: number } | undefined;
    try {
      if (channel !== "webhook" && channel !== "api_push") throw new ConnectorInputError();
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > SYNTHETIC_CONNECTOR_PROFILE.maxBytes) throw new ConnectorInputError();
      // Copy before awaiting secret storage so a mutable caller cannot swap signed bytes.
      const body = Buffer.from(bytes);
      const h = z.object({ version: z.literal("connector-signature.v1"),
        keyId: z.string().max(80).regex(/^[a-z0-9_-]+$(?![\s\S])/u),
        timestamp: z.string().regex(/^[0-9]{10}$(?![\s\S])/u),
        signature: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/u),
      }).strict().parse(headers);
      const seconds = Math.floor(this.now() / 1000);
      if (!Number.isSafeInteger(seconds) || Math.abs(seconds - Number(h.timestamp)) > SYNTHETIC_CONNECTOR_PROFILE.skewSeconds) throw new ConnectorInputError();
      const stored = await this.secrets.read(this.config.CONNECTOR_CREDENTIAL_REF);
      z.guid().parse(stored.bindingId);
      known = { bindingId: stored.bindingId, databaseToken: stored.databaseToken };
      // A race guard after the await; stays unrecorded like the first skew check.
      if (Math.abs(Math.floor(this.now() / 1000) - Number(h.timestamp)) > SYNTHETIC_CONNECTOR_PROFILE.skewSeconds) { known = undefined; throw new ConnectorInputError(); }
      reason = "SIGNATURE_INVALID";
      const key = Object.hasOwn(stored.signingKeys, h.keyId) ? stored.signingKeys[h.keyId] : undefined;
      if (!key || key.byteLength < 32) throw new ConnectorInputError();
      const expected = createHmac("sha256", key)
        .update(`connector-signature.v1\n${channel}\n${h.keyId}\n${stored.bindingId}\n${h.timestamp}\n`).update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(h.signature, "hex"))) throw new ConnectorInputError();
      verified = { sha256: createHash("sha256").update(body).digest("hex"), bytes: body.byteLength };
      reason = "MALFORMED_BODY";
      const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      reason = "SCHEMA_INVALID";
      const input = connectorInputV1.parse(json);
      verified.eventId = input.eventId;
      reason = "INTAKE_REFUSED";
      return receiptV1.parse(await this.intake.stage(stored.bindingId, stored.databaseToken, input));
    } catch {
      if (known && reason && this.refusals) {
        const record = connectorRefusalRecordV1.safeParse({ transport: channel === "webhook" ? "push_webhook" : "push_api", reason,
          event_id: verified?.eventId ?? null, body_sha256: verified?.sha256 ?? null, body_bytes: verified?.bytes ?? null });
        const log = this.refusals, at = known;
        if (record.success) await boundedRefusalNote(() => log.note(at.bindingId, at.databaseToken, record.data));
      }
      // Never propagate provider/store/driver/Zod errors containing credentials or bodies.
      throw new ConnectorInputError();
    }
  }
}

/** Dedicated connection authenticated only as jobguard_connector, never business runtime.
 * The database derives tenant/namespace from the secret-bound, expiring fixture binding.
 * One statement commits source identity, immutable receipt and audit atomically. Retrying
 * after a lost acknowledgement returns that receipt; it never repeats a business effect.
 */
export class PostgresConnectorIntake implements ConnectorIntake {
  constructor(private readonly pool: Pick<Pool, "query">) {}
  async stage(bindingId: string, databaseToken: string, input: ConnectorInput): Promise<ConnectorReceipt> {
    try {
      const result = await this.pool.query<{ receipt: unknown }>(
        "SELECT connector.intake($1::uuid,$2::text,$3::jsonb) AS receipt",
        [bindingId, databaseToken, JSON.stringify(connectorInputV1.parse(input))],
      );
      return receiptV1.parse(result.rows[0]?.receipt);
    } catch { throw new ConnectorInputError(); }
  }
}

/** EP-D6b: the refusal log over a jobguard_connector pool, in its own statement (own transaction), so a
 * refused stage's rollback cannot take the row with it. Errors are the caller's to swallow. Notes past the
 * waiting capacity are dropped, as on the machine log. */
export class PostgresConnectorRefusalLog implements ConnectorRefusalLog {
  private readonly slots: RefusalNoteCapacity;
  constructor(private readonly pool: Pick<Pool, "query">, capacity = 32) { this.slots = new RefusalNoteCapacity(capacity); }
  async note(bindingId: string, databaseToken: string, record: ConnectorRefusalRecordV1): Promise<void> {
    await this.slots.run(() => this.write(bindingId, databaseToken, record));
  }
  private async write(bindingId: string, databaseToken: string, record: ConnectorRefusalRecordV1): Promise<void> {
    await this.pool.query("SELECT connector.note_refusal($1::uuid,$2::text,$3::jsonb)", [bindingId, databaseToken, JSON.stringify(connectorRefusalRecordV1.parse(record))]);
  }
}
