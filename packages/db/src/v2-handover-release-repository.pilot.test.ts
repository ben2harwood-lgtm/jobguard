// HO-SEND U7 (pilot): the email goes only to the address the builder confirmed, and a corrected address gets its own link.
// The transaction is a stand-in that answers each statement the release makes; the 2374 guard has its own seed probes.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ party: "sam@example.com", live: null as null | { id: string; recipient: string }, sql: [] as string[],
  inserted: [] as { table: string; values: unknown[] }[] }));
vi.mock("./tenant-context.js", () => ({
  withTenant: async (_pool: unknown, _context: unknown, work: (db: unknown) => Promise<unknown>) => work({ $client: { query: async (sql: string, values: unknown[] = []) => {
    h.sql.push(sql);
    if (/v2_work_plan_editor/u.test(sql)) return { rows: [{ id: "actor" }] };
    if (/WHERE \(tenant_id, command_id\)/u.test(sql)) return { rows: [] };
    if (/FROM app\.v2_handover_version/u.test(sql)) return { rows: [{ contentHash: "c".repeat(64) }] };
    if (/JOIN app\.v2_pilot_close_email e ON/u.test(sql) && /r\.expires_at > \$4/u.test(sql)) {
      // As the real query: this version's live link, if it went to the address passed (when one is passed).
      const recipient = values.find((value, index) => index > 3 && typeof value === "string") as string | undefined;
      return { rows: h.live && (recipient === undefined || recipient.toLowerCase() === h.live.recipient) ? [{ id: h.live.id }] : [] };
    }
    if (/FROM app\.job_party_current/u.test(sql)) return { rows: [{ email: h.party, bindingId: "b", revisionId: "r" }] };
    if (/^\s*INSERT INTO app\.v2_handover_release/u.test(sql)) { h.inserted.push({ table: "release", values }); return { rows: [] }; }
    if (/INSERT INTO app\.v2_pilot_close_email /u.test(sql)) { h.inserted.push({ table: "claim", values }); return { rows: [] }; }
    if (/FROM app\.v2_handover_release r\s+LEFT JOIN app\.v2_handover_acknowledgement/u.test(sql)) {
      const made = h.inserted.find(row => row.table === "release");
      return { rows: [...(h.live ? [{ releaseId: h.live.id, version: 1, recipient: h.live.recipient, emailed: "sent" }] : []),
        ...(made ? [{ releaseId: made.values[2], version: 1, recipient: made.values[5], emailed: "claimed" }] : [])] };
    }
    return { rows: [] };
  } } }),
}));
vi.mock("./audit.js", () => ({ appendAuditBatch: async () => undefined }));
vi.mock("./firm-profile-repository.js", () => ({ readFirmProfile: async () => ({ tradingName: "Lee & Sons" }) }));
vi.mock("./v2-local-catcher.js", () => ({ assertV2Recipient: () => undefined, captureV2Delivery: () => undefined }));

const { HandoverReleaseRepository, HandoverReleaseError } = await import("./v2-handover-release-repository.js");
const command = () => ({ version: "v2-handover-release-command.v1", commandId: crypto.randomUUID(), handoverVersion: 1, expiresInDays: 30 });
const release = (expectedRecipient?: string) => new HandoverReleaseRepository({} as never, () => Date.parse("2026-12-27T12:00:00Z"))
  .release({ tenantId: "t" } as never, "job", "session", command(), { pilot: true, ...(expectedRecipient ? { expectedRecipient } : {}) });
beforeEach(() => { Object.assign(h, { party: "sam@example.com", live: null, sql: [], inserted: [] }); });

describe("HO-SEND U7: the pilot release and the address the builder confirmed", () => {
  it("U7-P1-1: the customer's email changed after the builder checked it: refused before any release or claim", async () => {
    h.party = "jo@example.com";
    await expect(release("sam@example.com")).rejects.toMatchObject({ code: "HANDOVER_RECIPIENT_CHANGED" });
    expect(h.inserted).toEqual([]);
  });

  it("U7-P1-1: the confirmed address is compared ignoring case and spaces, and then released and claimed for it", async () => {
    h.party = " Sam@Example.com ";
    const result = await release("sam@example.com");
    expect(result.token).toBeTruthy();
    expect(h.inserted.map(row => row.table)).toEqual(["release", "claim"]);
  });

  it("U7-P1-2: after the email is corrected, a new tap makes a new link for the new address; the old address's link is not reused", async () => {
    h.live = { id: "old-release", recipient: "sam@exmaple.com" };
    h.party = "sam@example.com";
    const result = await release("sam@example.com");
    expect([result.replayed, Boolean(result.token), result.recipient]).toEqual([false, true, "sam@example.com"]);
    expect(h.inserted.find(row => row.table === "release")?.values[5]).toBe("sam@example.com");
  });

  it("U7-P1-2: the same address's live link still stops a second email", async () => {
    h.live = { id: "old-release", recipient: "sam@example.com" };
    const result = await release("sam@example.com");
    expect([result.replayed, result.token, result.release.releaseId]).toEqual([true, null, "old-release"]);
    expect(h.inserted).toEqual([]);
  });

  it("the new refusal is a typed error", () => {
    expect(new HandoverReleaseError("HANDOVER_RECIPIENT_CHANGED").code).toBe("HANDOVER_RECIPIENT_CHANGED");
  });
});
