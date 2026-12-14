import { afterEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { DEMO_IDENTITY_USER_ID, DEMO_MEMBERSHIP_ID, DEMO_TENANT_ID, VariationRepository, practiceOwnedJobsSql } from "@jobguard/db";
import { createHash } from "node:crypto";
import { VariationApplication } from "./variation.application.js";
import { variationCommandV1 } from "./contracts.js";

const session = "18000000-0000-4000-8000-000000000001";
const job = "18000000-0000-4000-8000-000000000002";
const input = {
 version: "variation-command.v1", action: "propose", proposalId: "18000000-0000-4000-8000-000000000003",
 scopeItemId: "18000000-0000-4000-8000-000000000004", existingScopeItemId: null, lineageParentScopeItemId: null,
 captureText: "Fictional outside tap fitted", description: "Synthetic tap",
 price: { quantity: "1", unit: "item", unitRatePence: 80000, direction: "addition" },
};
// Ownership is whatever the shared practice-session resolver runs (main's recursive practice_owned_job query);
// recognising it by the resolver's own SQL prefix keeps this test from pinning a copied literal.
const isOwnershipQuery = (sql: string) => sql.startsWith(practiceOwnedJobsSql());
const view = { baselinePence: 10000, capPence: 150, parentScopeItemId: input.scopeItemId, variations: [] };
function fixture(ownsJob: boolean, authenticates = true) {
 const query = vi.fn(async (sql: string) => ({ rows:
  sql === "SELECT app.current_actor() actor, app.current_tenant() tenant" ? [{ actor: DEMO_MEMBERSHIP_ID, tenant: DEMO_TENANT_ID }] :
  sql.includes("authenticate_practice_session") && authenticates
   ? [{ tenant_id: DEMO_TENANT_ID, membership_id: DEMO_MEMBERSHIP_ID, identity_user_id: DEMO_IDENTITY_USER_ID }]
   : isOwnershipQuery(sql) && ownsJob ? [{ id: job }] : [],
 }));
 const connect = vi.fn(async () => ({ query, release: vi.fn() }));
 const pool = { query, connect } as unknown as Pool;
 const capture = vi.spyOn(VariationRepository.prototype, "logBuilderExtra").mockResolvedValue({ variationId: input.proposalId });
 const read = vi.spyOn(VariationRepository.prototype, "read").mockResolvedValue(view);
 const transact = vi.spyOn(VariationRepository.prototype, "transact");
 return { pool, query, connect, capture, read, transact };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each([true, false])("owned propose preserves LogBuilderExtra provenance (priced: %s)", async priced => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 const f = fixture(true), app = new VariationApplication(f.pool, session);
 const command = priced ? input : { ...input, price: null };
 await app.command(job, command);
 expect(f.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tenantId: DEMO_TENANT_ID }), {
  version: "log-builder-extra.v1",
  proposal: { version: "variation-proposal.v1", id: input.proposalId, jobId: job, scopeItemId: input.scopeItemId,
   existingScopeItemId: null, lineageParentScopeItemId: null, captureKind: "text", captureText: input.captureText,
   description: input.description, suggestion: null },
  actorMembershipId: DEMO_MEMBERSHIP_ID, deviceId: null, deviceCapturedAt: null,
  price: priced ? { ...input.price, confirmedByMembershipId: DEMO_MEMBERSHIP_ID,
   rateProvenance: { kind: "human_entered", sourceRef: "synthetic://builder-entered", sourceHash: "8".repeat(64), rateVersion: "builder-price-v1" } } : null,
 });
 expect(f.transact).not.toHaveBeenCalled();
 const calls = f.query.mock.calls as unknown as [string, unknown[]?][];
 const digest = createHash("sha256").update(session).digest("hex");
 const ownership = calls.flatMap(([sql, values], index) => isOwnershipQuery(sql)
  ? [{ values, order: f.query.mock.invocationCallOrder[index]! }] : []);
 // One ownership check guards the propose command and one guards the response read, both on the session digest.
 expect(ownership.map(call => call.values)).toEqual([[DEMO_TENANT_ID, job, digest], [DEMO_TENANT_ID, job, digest]]);
 // Ownership is proven before the capture runs; the second check belongs to the read that follows it.
 const [captured] = f.capture.mock.invocationCallOrder;
 expect(ownership[0]!.order).toBeLessThan(captured!);
 expect(ownership[1]!.order).toBeGreaterThan(captured!);
 expect(calls.flatMap(([, values]) => values ?? [])).not.toContain(session);
});

it.each(["missing", "invented", "stranger"])("%s session is refused before capture, reads, parsing or replay", async scenario => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 const f = fixture(false, scenario === "stranger");
 const app = new VariationApplication(f.pool, scenario === "missing" ? undefined : session);
 const code = scenario === "stranger" ? "NOT_FOUND" : "UNAUTHENTICATED";
 await expect(app.get(job)).rejects.toMatchObject({ code });
 for (const raw of [input, input, { ...input, action: "revise" }, { ...input, action: "approve" }, { ...input, action: "reject" }, {}]) {
  await expect(app.command(job, raw)).rejects.toMatchObject({ code });
 }
 expect(f.capture).not.toHaveBeenCalled();
 expect(f.read).not.toHaveBeenCalled();
 expect(f.transact).not.toHaveBeenCalled();
 if (scenario !== "stranger") expect(f.connect).not.toHaveBeenCalled();
});


it("approval command distinguishes written customer evidence from the existing builder attestation", () => {
 const approval = { version: "variation-command.v1", action: "approve", variationId: input.proposalId,
  revisionId: input.scopeItemId, approvalId: job };
 const customer = { ...approval, method: "customer_evidence", evidenceId: session };
 const builder = { ...approval, attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" };
 expect(variationCommandV1.parse(customer)).toEqual(customer);
 expect(variationCommandV1.parse(builder)).toEqual(builder);
 for (const bad of [approval, { ...customer, evidenceId: undefined }, { ...approval, evidenceId: session },
  { ...customer, attestation: builder.attestation }, { ...builder, evidenceId: session },
  { ...approval, method: "customer_evidence", evidenceId: "not-an-id" }]) {
  expect(variationCommandV1.safeParse(bad).success).toBe(false);
 }
});

// Q144 DF-13: the words said for an extra ride beside the typed extra, in local V2 only.
const spoken = { text: "Fictional landing skirting as well, about four metres", acquisition: { contractVersion: "browser_local_dictation_v1",
 language: "en-GB", processLocally: true, audioUploaded: false, audioStored: false, humanEdited: false } };
it("Q144 local V2 passes the said words to the capture and leaves the extra a typed, unpriced capture of its description", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
 const f = fixture(true), app = new VariationApplication(f.pool, session);
 const said = vi.spyOn(VariationRepository.prototype, "readSpokenSources").mockResolvedValue(new Map());
 const result = await app.command(job, { ...input, price: null, spoken });
 expect(f.capture).toHaveBeenCalledOnce();
 const [, extra, words] = f.capture.mock.calls[0]!;
 expect(words).toEqual(spoken);
 expect(extra).toMatchObject({ price: null, proposal: { captureKind: "text", captureText: input.captureText, description: input.description } });
 expect(said).toHaveBeenCalled();
 expect(result.keepsSaidWords).toBe(true);
});

it("Q144 outside local V2 said words are refused before any capture, and the view offers no dictation", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
 const f = fixture(true), app = new VariationApplication(f.pool, session);
 const said = vi.spyOn(VariationRepository.prototype, "readSpokenSources");
 await expect(app.command(job, { ...input, spoken })).rejects.toThrow("INVALID_VARIATION_COMMAND");
 expect(f.capture).not.toHaveBeenCalled();
 const view = await app.get(job);
 expect(view.keepsSaidWords).toBeUndefined();
 expect(said).not.toHaveBeenCalled();
});

it("Q144 the command contract refuses over-long words, uploaded audio and unknown fields", () => {
 expect(variationCommandV1.safeParse({ ...input, spoken }).success).toBe(true);
 expect(variationCommandV1.safeParse({ ...input, spoken: { ...spoken, text: "a".repeat(50_001) } }).success).toBe(false);
 expect(variationCommandV1.safeParse({ ...input, spoken: { ...spoken, text: "" } }).success).toBe(false);
 expect(variationCommandV1.safeParse({ ...input, spoken: { ...spoken, acquisition: { ...spoken.acquisition, audioUploaded: true } } }).success).toBe(false);
 expect(variationCommandV1.safeParse({ ...input, spoken: { ...spoken, audio: "x" } }).success).toBe(false);
});

it("Q144 a view with saidText merges the words onto the right extra only", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
 const f = fixture(true), app = new VariationApplication(f.pool, session);
 const row = (id: string) => ({ id, scopeItemId: input.scopeItemId, existingScopeItemId: null, lineageParentScopeItemId: null,
  description: "Synthetic", captureText: "Synthetic", state: "proposed", currentRevisionId: null, revisions: [] });
 const a = "18000000-0000-4000-8000-00000000000a", b = "18000000-0000-4000-8000-00000000000b";
 f.read.mockResolvedValue({ ...view, variations: [row(a), row(b)] });
 vi.spyOn(VariationRepository.prototype, "readSpokenSources").mockResolvedValue(new Map([[b, "Said for b"]]));
 const result = await app.get(job);
 expect(result.variations.map(v => v.saidText)).toEqual([undefined, "Said for b"]);
});
