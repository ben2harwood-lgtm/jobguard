// EP-D6b: refused intake attempts are noted after the credential read only, with the reason the SQL log expects,
// and the sender's answer is identical whether the log is absent, succeeds or throws. Made-up data only.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ConnectorRefusalRecordV1 } from "@jobguard/core";
import { PostgresConnectorRefusalLog, REFUSAL_NOTE_BUDGET_MS, RefusalNoteCapacity, SyntheticConnectorInbound, type ConnectorInput, type ConnectorRefusalLog, type ConnectorSecretStore } from "./inbound.js";
import { FictionalMachineConnection, MACHINE_PATH, PostgresMachineRefusalLog, machineSigningBytes, type MachineAuthority, type MachineRefusalLog, type MachineRequest } from "./machine.js";

const config = { CONNECTOR_CONFIG_VERSION: "connector-environment.v1", JOBGUARD_ENV: "synthetic_demo",
  CONNECTOR_ENDPOINT_KIND: "fake", CONNECTOR_ENDPOINT_REF: "fixture:inbound", CONNECTOR_CREDENTIAL_REF: "fixture:keyring" };
const now = 1_798_000_000_000, bindingId = "10000000-0000-4000-8000-000000000001", key = Buffer.alloc(32, 42);
const work: ConnectorInput = { version: "connector-input.v1", eventId: "fixture:event", kind: "work_order", subject: "fixture:order", revision: 1, document: "fixture:doc" };
const encode = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sign = (body: Uint8Array, channel = "webhook", timestamp = String(now / 1000), keyId = "current") => ({ version: "connector-signature.v1", keyId, timestamp,
  signature: createHmac("sha256", key).update(`connector-signature.v1\n${channel}\n${keyId}\n${bindingId}\n${timestamp}\n`).update(body).digest("hex") });
type Mode = "absent" | "ok" | "throws" | "sync-throws" | "never";
function push(mode: Mode, stageFails = false) {
  const read = vi.fn<ConnectorSecretStore["read"]>(async () => ({ bindingId, databaseToken: "fixture-database-token-with-32-bytes", signingKeys: { current: key } }));
  const stage = vi.fn(async (_b: string, _t: string, input: ConnectorInput) => {
    if (stageFails) throw new Error("23505"); return { version: "connector-receipt.v1" as const, eventId: input.eventId, state: "staged" as const, domainEffects: 0 as const };
  });
  const notes: [string, string, ConnectorRefusalRecordV1][] = [];
  const log: ConnectorRefusalLog = { note: mode === "sync-throws" ? (() => { throw new Error("boom"); }) as never
    : async (b, t, r) => { notes.push([b, t, r]); if (mode === "throws") throw new Error("db down"); if (mode === "never") await new Promise(() => undefined); } };
  return { read, stage, notes, inbound: new SyntheticConnectorInbound(config, { read }, { stage }, () => now, mode === "absent" ? undefined : log) };
}
const answer = (p: Promise<unknown>) => p.then(v => ({ ok: v }), (e: Error & { code?: string }) => ({ name: e.name, code: e.code, message: e.message, keys: Object.keys(e) }));

describe("EP-D6b push refusal log", () => {
  const cases: [string, () => { headers: unknown; body: Uint8Array }, ConnectorRefusalRecordV1 | null][] = [
    ["bad signature", () => ({ headers: { ...sign(encode(work)), signature: "0".repeat(64) }, body: encode(work) }), { transport: "push_webhook", reason: "SIGNATURE_INVALID", event_id: null, body_sha256: null, body_bytes: null }],
    ["unknown key", () => ({ headers: sign(encode(work), "webhook", String(now / 1000), "retired"), body: encode(work) }), { transport: "push_webhook", reason: "SIGNATURE_INVALID", event_id: null, body_sha256: null, body_bytes: null }],
    ["not JSON", () => ({ headers: sign(encode("{nope")), body: encode("{nope") }), { transport: "push_webhook", reason: "MALFORMED_BODY", event_id: null, body_sha256: sha(encode("{nope")), body_bytes: 5 }],
    ["wrong schema", () => ({ headers: sign(encode({ ...work, price: 1 })), body: encode({ ...work, price: 1 }) }), { transport: "push_webhook", reason: "SCHEMA_INVALID", event_id: null, body_sha256: sha(encode({ ...work, price: 1 })), body_bytes: encode({ ...work, price: 1 }).byteLength }],
    // Before the credential read: never recorded, and the secret store is not read on clock skew.
    ["stale", () => ({ headers: sign(encode(work), "webhook", String(now / 1000 - 301)), body: encode(work) }), null],
    ["oversized", () => ({ headers: sign(Buffer.alloc(16_385)), body: Buffer.alloc(16_385) }), null],
    ["bad header", () => ({ headers: { version: "connector-signature.v1" }, body: encode(work) }), null],
  ];
  it.each(cases)("%s: same answer with the log absent, working, throwing or throwing synchronously; noted once only after the credential read", async (_name, make, expected) => {
    const answers = [];
    for (const mode of ["absent", "ok", "throws", "sync-throws", "never"] as const) {
      const f = push(mode), { headers, body } = make();
      answers.push(await answer(f.inbound.receive("webhook", headers, body)));
      if (mode === "ok") expect(f.notes).toEqual(expected ? [[bindingId, "fixture-database-token-with-32-bytes", expected]] : []);
      if (!expected && _name === "stale") expect(f.read).not.toHaveBeenCalled();
    }
    expect(answers[0]).toMatchObject({ name: "ConnectorInputError", code: "CONNECTOR_INPUT_REFUSED" });
    for (const a of answers.slice(1)) expect(a).toEqual(answers[0]);
  });
  it("a refused stage is noted as INTAKE_REFUSED with the event id and body hash; success notes nothing", async () => {
    const f = push("ok", true), body = encode(work);
    await expect(f.inbound.receive("api_push", sign(body, "api_push"), body)).rejects.toMatchObject({ code: "CONNECTOR_INPUT_REFUSED" });
    expect(f.notes).toEqual([[bindingId, "fixture-database-token-with-32-bytes", { transport: "push_api", reason: "INTAKE_REFUSED", event_id: "fixture:event", body_sha256: sha(body), body_bytes: body.byteLength }]]);
    const ok = push("ok");
    expect(await ok.inbound.receive("webhook", sign(body), body)).toMatchObject({ state: "staged" });
    expect(ok.notes).toEqual([]);
  });
});

const mBody = encode(work);
function machine(mode: "absent" | "ok" | "throws" | "never") {
  const tenantId = randomUUID(), connectionId = randomUUID();
  const authority: MachineAuthority = { tenantId, environment: "synthetic_demo", clientContract: "fixture:client", machineActor: randomUUID(), capabilityVersion: 1, capabilities: ["work_order"], keyRefs: ["fixture:key"] };
  const h: MachineRequest = { version: "connector-machine-signature.v1", connectionId, tenantId, environment: "synthetic_demo", clientContract: "fixture:client", keyRef: "fixture:key", timestamp: String(now / 1000), nonce: "fictional_nonce_0001", signature: "" };
  const signM = (bytes: Uint8Array = mBody) => { h.signature = createHmac("sha256", key).update(machineSigningBytes(h, bytes)).digest("hex"); return h; };
  const store = { authority: vi.fn(async () => authority), stage: vi.fn(async () => ({ state: "staged", domainEffects: 0 })) };
  const token = vi.fn(async () => "fictional-db-token-with-32-bytes-x");
  const notes: [string, string, ConnectorRefusalRecordV1][] = [];
  const log: MachineRefusalLog = { note: async (c, t, r) => { notes.push([c, t, r]); if (mode === "throws") throw new Error("db down"); if (mode === "never") await new Promise(() => undefined); } };
  return { authority, h, signM, store, token, notes, service: new FictionalMachineConnection(store, { token, key: async () => key }, () => now, mode === "absent" ? undefined : log) };
}
describe("EP-D6b machine refusal log", () => {
  const reasons: [string, (f: ReturnType<typeof machine>) => Uint8Array, string | null][] = [
    ["inactive or unknown connection (authority refused)", f => { f.store.authority.mockRejectedValueOnce(new Error("42501")); f.signM(); return mBody; }, "INTAKE_REFUSED"],
    ["tenant mismatch", f => { f.h.tenantId = randomUUID(); f.signM(); return mBody; }, "AUTHORITY_MISMATCH"],
    ["key not in authority", f => { f.h.keyRef = "fixture:other"; f.signM(); return mBody; }, "SIGNATURE_INVALID"],
    ["bad signature", f => { f.signM(); f.h.signature = "0".repeat(64); return mBody; }, "SIGNATURE_INVALID"],
    ["not JSON", f => { const b = encode("{nope"); f.signM(b); return b; }, "MALFORMED_BODY"],
    ["wrong schema", f => { const b = encode({ ...work, price: 1 }); f.signM(b); return b; }, "SCHEMA_INVALID"],
    ["capability not listed", f => { f.authority.capabilities = ["billing_status"]; f.signM(); return mBody; }, "CAPABILITY_NOT_LISTED"],
    ["export_delivery on the machine path", f => { const b = encode({ version: "connector-input.v1", eventId: "fixture:d", subject: "fixture:s", revision: 1, kind: "export_delivery", outcome: "rejected" }); f.signM(b); return b; }, "CAPABILITY_NOT_LISTED"],
    ["stage refused", f => { f.store.stage.mockRejectedValueOnce(new Error("23505")); f.signM(); return mBody; }, "INTAKE_REFUSED"],
    ["stale (before the token read)", f => { f.h.timestamp = String(now / 1000 - 301); f.signM(); return mBody; }, null],
  ];
  it.each(reasons)("%s", async (_name, setup, reason) => {
    const answers = [];
    for (const mode of ["absent", "ok", "throws", "never"] as const) {
      const f = machine(mode), body = setup(f);
      answers.push(await answer(f.service.receive("POST", MACHINE_PATH, f.h, body)));
      if (mode === "ok") {
        expect(f.notes.map(n => [n[0], n[2].transport, n[2].reason])).toEqual(reason ? [[f.h.connectionId, "machine", reason]] : []);
        if (!reason) expect(f.token).not.toHaveBeenCalled();
      }
    }
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ code: "CONNECTOR_INPUT_REFUSED" });
  });
});

describe("EP-D6b refusal notes are bounded (#1252 Codex P2)", () => {
  it("a note that never settles cannot hold the refused sender past the budget, on either transport", async () => {
    const p = push("never"), body = encode("{nope"), started = Date.now();
    await expect(p.inbound.receive("webhook", sign(body), body)).rejects.toMatchObject({ code: "CONNECTOR_INPUT_REFUSED" });
    const m = machine("never"); m.signM(); m.h.signature = "0".repeat(64);
    await expect(m.service.receive("POST", MACHINE_PATH, m.h, mBody)).rejects.toMatchObject({ code: "CONNECTOR_INPUT_REFUSED" });
    expect(p.notes).toHaveLength(1); expect(m.notes).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(REFUSAL_NOTE_BUDGET_MS * 2 + 1_000);
  });
  const logs = {
    machine: (query: unknown, capacity: number) => new PostgresMachineRefusalLog({ query } as never, capacity),
    push: (query: unknown, capacity: number) => new PostgresConnectorRefusalLog({ query } as never, capacity),
  };
  const record: ConnectorRefusalRecordV1 = { transport: "machine", reason: "SIGNATURE_INVALID", event_id: null, body_sha256: null, body_bytes: null };
  const pushRecord: ConnectorRefusalRecordV1 = { ...record, transport: "push_webhook" };
  it("a refusal-note capacity that is not a positive whole number fails closed at construction (#1269 LATER)", () => {
    for (const bad of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => new RefusalNoteCapacity(bad)).toThrow("REFUSAL_NOTE_CAPACITY_INVALID");
      for (const make of Object.values(logs)) expect(() => make(vi.fn(), bad)).toThrow("REFUSAL_NOTE_CAPACITY_INVALID");
    }
    expect(new RefusalNoteCapacity(1).capacity).toBe(1);
  });
  for (const [name, make] of Object.entries(logs)) {
    const rec = name === "push" ? pushRecord : record;
    it(`the Postgres ${name} log drops notes past its waiting capacity instead of queueing them`, async () => {
      const release: Array<() => void> = [];
      const query = vi.fn(() => new Promise(resolve => release.push(() => resolve({ rows: [] }))));
      const log = make(query, 2);
      const first = [log.note(randomUUID(), "t", rec), log.note(randomUUID(), "t", rec)];
      await log.note(randomUUID(), "t", rec); // third returns at once: dropped, not queued
      expect(query).toHaveBeenCalledTimes(2);
      release.forEach(r => r()); await Promise.all(first);
      await expect(Promise.race([log.note(randomUUID(), "t", rec), Promise.resolve("queued")])).resolves.toBe("queued");
      expect(query).toHaveBeenCalledTimes(3); // capacity frees once the earlier notes finish
    });
    it(`the Postgres ${name} log frees a slot when its query is rejected`, async () => {
      const fail: Array<(e: Error) => void> = [];
      const query = vi.fn(() => new Promise((_resolve, reject) => fail.push(reject)));
      const log = make(query, 1);
      const held = log.note(randomUUID(), "t", rec);
      await log.note(randomUUID(), "t", rec); // full: dropped
      expect(query).toHaveBeenCalledTimes(1);
      fail[0]!(new Error("fixture: database refused"));
      await expect(held).rejects.toThrow("fixture: database refused"); // the caller's bounded note swallows it
      void log.note(randomUUID(), "t", rec).catch(() => undefined);
      expect(query).toHaveBeenCalledTimes(2); // the rejected note's slot was freed
    });
  }
});
