import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Pool } from "pg";
import { connectorRefusalRecordV1, type ConnectorRefusalReason, type ConnectorRefusalRecordV1 } from "@jobguard/core";
import { boundedRefusalNote, connectorInputV1, ConnectorInputError, type ConnectorInput } from "./inbound.js";

const fixture = z.string().regex(/^fixture:[a-z0-9_-]{1,112}$(?![\s\S])/u);
const capability = z.enum(["work_order", "billing_status", "materials_issue"]);
export const machineAuthorityV1 = z.object({
  tenantId: z.guid(), environment: z.literal("synthetic_demo"), clientContract: fixture,
  machineActor: z.guid(), capabilityVersion: z.number().int().positive(),
  capabilities: z.array(capability).min(1), keyRefs: z.array(fixture),
}).strict();
export type MachineAuthority = z.infer<typeof machineAuthorityV1>;
export const machineRequestV1 = z.object({
  version: z.literal("connector-machine-signature.v1"), connectionId: z.guid(),
  tenantId: z.guid(), environment: z.literal("synthetic_demo"), clientContract: fixture,
  keyRef: fixture, timestamp: z.string().regex(/^[0-9]{10}$(?![\s\S])/u),
  nonce: z.string().regex(/^[a-zA-Z0-9_-]{16,120}$(?![\s\S])/u), signature: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/u),
}).strict();
export type MachineRequest = z.infer<typeof machineRequestV1>;
export const MACHINE_PATH = "/connectors/machine/intake";
export const MACHINE_MAX_BYTES = 1_048_576;
/** All authority selectors are signed as well as method, exact path, timestamp, nonce and
 * raw body hash. No query-string aliases, cookie, tenant context or member session. */
export function machineSigningBytes(h: Omit<MachineRequest, "signature">, body: Uint8Array): string {
  return [h.version, "POST", MACHINE_PATH, h.connectionId, h.tenantId, h.environment,
    h.clientContract, h.keyRef, h.timestamp, h.nonce, createHash("sha256").update(body).digest("hex")].join("\n");
}
export interface MachineStore {
  authority(connectionId: string, token: string): Promise<MachineAuthority>;
  stage(connectionId: string, token: string, authority: MachineAuthority, request: MachineRequest, input: ConnectorInput): Promise<unknown>;
}
export interface FictionalMachineSecrets {
  token(connectionId: string): Promise<string>;
  key(fixtureLabel: string): Promise<Uint8Array>;
}
/** EP-D6b, beside the machine store (not part of the A4c freeze). The database re-checks the server's token for the
 * named connection and records nothing when it does not match; it never changes the sender's answer. */
export interface MachineRefusalLog {
  note(connectionId: string, token: string, record: ConnectorRefusalRecordV1): Promise<void>;
}
/** Dark application: no environment switch can register this service or controller.
 * Production secret resolution, endpoint and real credentials remain unavailable. */
export class FictionalMachineConnection {
  constructor(private readonly store: MachineStore, private readonly secrets: FictionalMachineSecrets,
    private readonly now: () => number = Date.now, private readonly refusals?: MachineRefusalLog) {}
  async receive(method: string, path: string, rawHeaders: unknown, rawBody: Uint8Array) {
    // Set only once the server's own token for the named connection has been read.
    let known: { connectionId: string; token: string } | undefined;
    let reason: ConnectorRefusalReason | undefined;
    let verified: { eventId?: string; sha256: string; bytes: number } | undefined;
    try {
      if (method !== "POST" || path !== MACHINE_PATH || !(rawBody instanceof Uint8Array) || rawBody.byteLength > MACHINE_MAX_BYTES)
        throw new ConnectorInputError();
      const body = Buffer.from(rawBody), h = machineRequestV1.parse(rawHeaders);
      const fresh = () => Number.isSafeInteger(this.now()) && Math.abs(Math.floor(this.now() / 1000) - Number(h.timestamp)) <= 300;
      if (!fresh()) throw new ConnectorInputError();
      const token = await this.secrets.token(h.connectionId);
      known = { connectionId: h.connectionId, token };
      // The database decides: an inactive connection with this token is CONNECTION_INACTIVE; otherwise nothing.
      reason = "INTAKE_REFUSED";
      const authority = machineAuthorityV1.parse(await this.store.authority(h.connectionId, token));
      reason = "AUTHORITY_MISMATCH";
      if (authority.tenantId !== h.tenantId || authority.environment !== h.environment || authority.clientContract !== h.clientContract)
        throw new ConnectorInputError();
      reason = "SIGNATURE_INVALID";
      if (!authority.keyRefs.includes(h.keyRef)) throw new ConnectorInputError();
      const key = await this.secrets.key(h.keyRef);
      if (key.byteLength < 32) throw new ConnectorInputError();
      const signature = createHmac("sha256", key).update(machineSigningBytes(h, body)).digest();
      if (!timingSafeEqual(signature, Buffer.from(h.signature, "hex"))) throw new ConnectorInputError();
      // A race guard after the awaits; stays unrecorded like the first skew check.
      if (!fresh()) { known = undefined; throw new ConnectorInputError(); }
      verified = { sha256: createHash("sha256").update(body).digest("hex"), bytes: body.byteLength };
      reason = "MALFORMED_BODY";
      const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      reason = "SCHEMA_INVALID";
      const input = connectorInputV1.parse(json);
      verified.eventId = input.eventId;
      reason = "CAPABILITY_NOT_LISTED";
      if (input.kind === "export_delivery" || !authority.capabilities.includes(input.kind)) throw new ConnectorInputError();
      reason = "INTAKE_REFUSED";
      return await this.store.stage(h.connectionId, token, authority, h, input);
    } catch {
      if (known && reason && this.refusals) {
        const record = connectorRefusalRecordV1.safeParse({ transport: "machine", reason,
          event_id: verified?.eventId ?? null, body_sha256: verified?.sha256 ?? null, body_bytes: verified?.bytes ?? null });
        const log = this.refusals, at = known;
if (record.success) await boundedRefusalNote(() => log.note(at.connectionId, at.token, record.data));
      }
      throw new ConnectorInputError();
    }
  }
}
export class PostgresMachineStore implements MachineStore {
  constructor(private readonly pool: Pick<Pool, "query">) {}
  async authority(c: string, token: string) {
    const result = await this.pool.query<{ value: unknown }>("SELECT connector.machine_authority($1,$2) value", [c, token]);
    return machineAuthorityV1.parse(result.rows[0]?.value);
  }
  async stage(c: string, token: string, authority: MachineAuthority, h: MachineRequest, input: ConnectorInput) {
    const result = await this.pool.query<{ value: unknown }>("SELECT connector.machine_stage($1,$2,$3::jsonb,$4,$5,$6::bigint,$7::jsonb) value",
      [c, token, JSON.stringify(authority), h.keyRef, h.nonce, h.timestamp, JSON.stringify(input)]);
    return result.rows[0]?.value;
  }
}
/** EP-D6b: the machine refusal log over the same jobguard_machine pool, in its own statement (own transaction). */
export class PostgresMachineRefusalLog implements MachineRefusalLog {
  private pending = 0;
  /** At most `capacity` notes wait for the pool at once; past that a note is dropped, never queued (#1252 Codex P2). */
  constructor(private readonly pool: Pick<Pool, "query">, private readonly capacity = 32) {}
  async note(connectionId: string, token: string, record: ConnectorRefusalRecordV1): Promise<void> {
    if (this.pending >= this.capacity) return;
    this.pending++;
    try { await this.write(connectionId, token, record); } finally { this.pending--; }
  }
  private async write(connectionId: string, token: string, record: ConnectorRefusalRecordV1): Promise<void> {
    await this.pool.query("SELECT connector.machine_note_refusal($1::uuid,$2::text,$3::jsonb)", [connectionId, token, JSON.stringify(connectorRefusalRecordV1.parse(record))]);
  }
}
