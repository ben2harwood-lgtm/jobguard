import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { derivedUuid, PracticeAccessError } from "@jobguard/db";
import { GET, POST } from "./route";

const { cookie, authorize, query, audit, proofScopes, requireLive } = vi.hoisted(() => ({
  cookie: vi.fn(), authorize: vi.fn(), query: vi.fn(), audit: vi.fn(), proofScopes: vi.fn(), requireLive: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../../lib/synthetic-server", () => ({
  hasSyntheticSession: (value: string | undefined) => !!value, syntheticPool: () => "pool",
  practiceFailure: () => null,
}));
vi.mock("@jobguard/db", async importOriginal => ({
  ...await importOriginal<typeof import("@jobguard/db")>(),
  authorizePracticeJob: authorize, practiceMaterialPool: (pool: unknown) => pool,
  withTenant: (_pool: unknown, _context: unknown, read: (db: unknown) => unknown) => read({ $client: { query } }),
  appendAuditBatch: audit, listConfirmedPracticeScopes: proofScopes, requireLiveJob: requireLive,
}));

const origin = "https://jobguard-v2.invalid";
const jobId = "10000000-0000-4000-8000-000000000001";
const tenantId = "10000000-0000-4000-8000-000000000002";
const actor = "10000000-0000-4000-8000-000000000003";
const commandId = "10000000-0000-4000-8000-000000000004";
const scopeItemId = "10000000-0000-4000-8000-000000000005";
const proofId = "10000000-0000-4000-8000-000000000006";
const params = { params: Promise.resolve({ id: jobId }) };
const command = { version: "v2-scope-progress-command.v1", commandId, scopeItemId, expectedRevision: 0 };
const post = (body: unknown, headers: HeadersInit = { origin }) => POST(new Request("http://127.0.0.1:3400/", {
  method: "POST", headers, body: JSON.stringify(body),
}), params);

let rows: { scopeItemId: string; stage: string; revision: number; description: string }[];
let receipt: { eventType: string; requestHash: string } | undefined;
const transitions = () => query.mock.calls.filter(([sql]) => sql.includes("app.transition_scope_progress"));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  vi.stubEnv("AUTH_ALLOWED_ORIGIN", origin);
  cookie.mockReturnValue({ value: actor });
  authorize.mockResolvedValue({ context: { tenantId }, digest: "digest" });
  proofScopes.mockResolvedValue([{ id: proofId }]);
  rows = [{ scopeItemId, description: "Refit trim", stage: "not_started", revision: 0 },
    { scopeItemId: proofId, description: "Fit lights", stage: "in_progress", revision: 1 }];
  receipt = undefined;
  query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.includes("v2_work_plan_editor")) return { rows: [{ id: actor }] };
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("FROM app.audit_event")) return { rows: receipt ? [receipt] : [] };
    if (sql.includes("SELECT status FROM app.job")) return { rows: [{ status: "live" }] };
    if (sql.includes("FROM app.scope_progress p")) return { rows: rows.map(row => ({ ...row })) };
    if (sql.includes("FROM app.scope_progress")) return { rows: rows.filter(row => row.scopeItemId === values[2]).map(row => ({ ...row })) };
    if (sql.includes("app.transition_scope_progress")) {
      const row = rows.find(item => item.scopeItemId === values[2])!;
      expect(row.revision).toBe(values[3]);
      row.stage = String(values[4]); row.revision++;
      return { rows: [] };
    }
    throw new Error(`Unexpected query ${sql}`);
  });
  audit.mockImplementation(async (_db, [event]) => {
    receipt = { eventType: event.eventType, requestHash: event.payload.hashes.requestHash };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("V2 handover scope progress", () => {
  it("shows saved scope progress, while reserving the proof item for the proof card", async () => {
    const response = await GET(new Request(origin), params);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ canRecord: true, items: [
      { ...rows[0], proofRequired: false }, { ...rows[1], proofRequired: true },
    ] });
  });

  it("records both legal transitions in order and returns an exact replay without another audit event", async () => {
    expect((await post(command)).status).toBe(204);
    expect(transitions().map(([, values]) => values)).toEqual([
      [tenantId, jobId, scopeItemId, 0, "in_progress", "start"],
      [tenantId, jobId, scopeItemId, 1, "complete", "complete"],
    ]);
    const id = derivedUuid(`v2.scope_progress.updated:${tenantId}:${actor}:${commandId}`);
    expect(audit).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ id,
      actorRef: `membership:${actor}`, subjectRef: scopeItemId, payload: expect.objectContaining({ references: { commandId, jobId, stage: "complete", revision: "2" } }),
    })]);
    expect((await post(command)).status).toBe(204);
    expect((await post({ ...command, expectedRevision: 1 })).status).toBe(409);
    expect(transitions()).toHaveLength(2);
    expect(audit).toHaveBeenCalledTimes(1);
    const view = await (await GET(new Request(origin), params)).json();
    expect(view.items[0]).toMatchObject({ stage: "complete", revision: 2 });
  });

  it("completes an in-progress item with one transition", async () => {
    rows[0] = { ...rows[0]!, stage: "in_progress", revision: 1 };
    expect((await post({ ...command, expectedRevision: 1 })).status).toBe(204);
    expect(transitions().map(([, values]) => values)).toEqual([[tenantId, jobId, scopeItemId, 1, "complete", "complete"]]);
  });

  it("refuses the proof item, stale revisions and a scope item missing from this job", async () => {
    expect(await (await post({ ...command, scopeItemId: proofId, expectedRevision: 1 })).json()).toEqual({ code: "PROOF_REQUIRED" });
    expect(await (await post({ ...command, expectedRevision: 4 })).json()).toEqual({ code: "REVISION_CONFLICT" });
    expect((await post({ ...command, scopeItemId: jobId })).status).toBe(404);
    expect(transitions()).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
  });

  it("refuses non-V2, missing or foreign sessions and off-origin writes", async () => {
    expect((await post(command, { origin: "https://other.invalid", "x-forwarded-host": "jobguard-v2.invalid", "x-forwarded-proto": "https" })).status).toBe(403);
    expect((await post(command, {})).status).toBe(403);
    vi.stubEnv("AUTH_ALLOWED_ORIGIN", undefined);
    expect((await post(command, { origin: "http://127.0.0.1:3400" })).status).toBe(403);
    vi.stubEnv("AUTH_ALLOWED_ORIGIN", origin);
    expect(authorize).not.toHaveBeenCalled();
    cookie.mockReturnValueOnce(undefined);
    expect((await GET(new Request(origin), params)).status).toBe(401);
    authorize.mockRejectedValueOnce(new PracticeAccessError("NOT_FOUND"));
    expect((await post(command)).status).toBe(404);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await post(command)).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
});
