import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AuditVerificationError, canonicalAuditHash, verifyAuditChain, type AuditEvent, type AuditEventStub } from "./audit.js";

// Q100: the shared practice tenant's export carries another firm's events as stubs (their place and hashes only).
const tenantId = "11111111-1111-4111-8111-111111111111";
const payloadHash = createHash("sha256").update("{}").digest("hex");
function chain(length: number): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (let sequence = 1; sequence <= length; sequence += 1) {
    const base = { id: randomUUID(), version: "audit.v1" as const, tenantId, sequence, actorRef: "membership:fictional",
      eventType: "fictional.event", subjectType: "job", subjectRef: randomUUID(), occurredAt: new Date(Date.UTC(2026, 10, 30, 12, sequence)),
      payload: {}, payloadHash, previousHash: events.at(-1)?.eventHash ?? null };
    events.push({ ...base, eventHash: canonicalAuditHash(base) });
  }
  return events;
}
const stub = (event: AuditEvent): AuditEventStub =>
  ({ redacted: true, tenantId: event.tenantId, sequence: event.sequence, previousHash: event.previousHash, eventHash: event.eventHash });

describe("verifyAuditChain with another firm's events as stubs", () => {
  it("accepts a chain whose hidden events are stubs, and still checks the checkpoint", () => {
    const events = chain(4);
    const mixed = [events[0]!, stub(events[1]!), stub(events[2]!), events[3]!];
    expect(() => verifyAuditChain(mixed, { tenantId, sequence: 3, eventHash: events[2]!.eventHash, recordedAt: new Date() })).not.toThrow();
    expect(() => verifyAuditChain(mixed, { tenantId, sequence: 3, eventHash: events[1]!.eventHash, recordedAt: new Date() })).toThrow(AuditVerificationError);
  });
  it("refuses a stub out of place, off the chain, or with a malformed hash", () => {
    const events = chain(3);
    expect(() => verifyAuditChain([events[0]!, { ...stub(events[1]!), sequence: 3 }, events[2]!])).toThrow(AuditVerificationError);
    expect(() => verifyAuditChain([events[0]!, { ...stub(events[1]!), previousHash: "0".repeat(64) }, events[2]!])).toThrow(AuditVerificationError);
    expect(() => verifyAuditChain([events[0]!, { ...stub(events[1]!), eventHash: "0".repeat(64) }, events[2]!])).toThrow(AuditVerificationError);
    expect(() => verifyAuditChain([events[0]!, { ...stub(events[1]!), eventHash: "not-a-hash" }])).toThrow(AuditVerificationError);
    expect(() => verifyAuditChain([events[0]!, { ...stub(events[1]!), tenantId: randomUUID() }])).toThrow(AuditVerificationError);
  });
  it("still checks every full event's own hash beside a stub", () => {
    const events = chain(3);
    expect(() => verifyAuditChain([events[0]!, stub(events[1]!), { ...events[2]!, subjectRef: randomUUID() }])).toThrow(AuditVerificationError);
  });
});
