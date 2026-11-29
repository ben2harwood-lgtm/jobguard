import { jobSourceFailure } from "@jobguard/api/workspace";
import {
  appendAuditBatch, authorizePracticeJob, derivedUuid, listConfirmedPracticeScopes, practiceMaterialPool,
  PracticeAccessError, requireLiveJob, rethrowJobWorkState, sha256Hex, withTenant, type TenantTransaction,
} from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../../lib/synthetic-server";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
const eventType = "v2.scope_progress.updated";
const uuid = z.uuid().transform(value => value.toLowerCase());
const markDoneV1 = z.strictObject({ version: z.literal("v2-scope-progress-command.v1"), commandId: uuid,
  scopeItemId: uuid, expectedRevision: z.number().int().nonnegative() });

type Progress = { stage: "not_started" | "in_progress" | "complete"; revision: number };
type ScopeItem = Progress & { scopeItemId: string; description: string };
export type ScopeProgressView = { canRecord: boolean; items: (ScopeItem & { proofRequired: boolean })[] };
type RouteContext = { params: Promise<{ id: string }> };
type Job = { db: TenantTransaction; tenantId: string; jobId: string; actor: string };

function problem(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

async function withProgress(context: RouteContext, action: (job: Job) => Promise<Response>, request?: Request) {
  if (process.env.JOBGUARD_ENV !== "synthetic_demo" || process.env.JOBGUARD_LOCAL_V2 !== "1") {
    return problem("SYNTHETIC_MODE_REQUIRED", 403);
  }
  if (request && !isTrustedBrowserOrigin(request, { JOBGUARD_ALLOWED_ORIGINS: process.env.AUTH_ALLOWED_ORIGIN })) {
    return problem("ORIGIN_FORBIDDEN", 403);
  }
  const token = (await cookies()).get("jg_session")?.value;
  if (!token || !hasSyntheticSession(token)) return problem("UNAUTHENTICATED", 401);
  const jobId = (await context.params).id.toLowerCase();
  try {
    const pool = syntheticPool();
    const auth = await authorizePracticeJob(pool, token, jobId);
    return await withTenant(practiceMaterialPool(pool, auth.digest), auth.context, async db => {
      const actor = (await db.$client.query<{ id: string | null }>(
        "SELECT app.v2_work_plan_editor($1) AS id", [sha256Hex(token)])).rows[0]?.id;
      if (!actor) throw new PracticeAccessError("NOT_FOUND");
      return action({ db, tenantId: auth.context.tenantId, jobId, actor });
    }).catch(rethrowJobWorkState);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "40001") return problem("REVISION_CONFLICT", 409);
    if (code === "P0002" || code === "JOB_NOT_FOUND") return problem("NOT_FOUND", 404);
    const refused = practiceFailure(error);
    if (refused) return refused;
    const failure = jobSourceFailure(error);
    return NextResponse.json(failure.body, { status: failure.status, headers });
  }
}

async function proofScope({ db, tenantId, jobId }: Job) {
  // Same confirmed scope identity and ordering as ProofApplication.project.
  return (await listConfirmedPracticeScopes(db, tenantId, jobId, 1))[0]?.id;
}

export function GET(_request: Request, context: RouteContext) {
  return withProgress(context, async job => {
    const { db, tenantId, jobId } = job;
    const source = (await db.$client.query<{ status: string }>("SELECT status FROM app.job WHERE tenant_id=$1 AND id=$2", [tenantId, jobId])).rows[0];
    if (!source) return problem("NOT_FOUND", 404);
    const anchor = await proofScope(job);
    const { rows } = await db.$client.query<ScopeItem>(`
      SELECT p.scope_item_id AS "scopeItemId", p.stage, p.revision, coalesce(
        (SELECT r.description FROM app.scope_revision r WHERE (r.tenant_id,r.job_id,r.scope_item_id)=(p.tenant_id,p.job_id,p.scope_item_id)
          ORDER BY r.revision DESC LIMIT 1),
        (SELECT r.description FROM app.variation v JOIN app.variation_revision r ON (r.tenant_id,r.job_id,r.id)=(v.tenant_id,v.job_id,v.current_revision_id)
          WHERE (v.tenant_id,v.job_id,v.scope_item_id)=(p.tenant_id,p.job_id,p.scope_item_id) AND v.existing_scope_item_id IS NULL
            AND v.state='approved' ORDER BY v.created_at,v.id LIMIT 1),
        'Scope item') AS description
      FROM app.scope_progress p JOIN app.scope_identity s ON (s.tenant_id,s.job_id,s.id)=(p.tenant_id,p.job_id,p.scope_item_id)
      WHERE (p.tenant_id,p.job_id)=($1,$2) ORDER BY s.created_at,s.id`, [tenantId, jobId]);
    const view: ScopeProgressView = { canRecord: source.status === "live", items: rows.map(row => ({ ...row, proofRequired: row.scopeItemId === anchor })) };
    return NextResponse.json(view, { headers });
  });
}

export function POST(request: Request, context: RouteContext) {
  return withProgress(context, async job => {
    const parsed = markDoneV1.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return problem("INVALID_COMMAND", 400);
    const { db, tenantId, jobId, actor } = job;
    const { commandId, scopeItemId, expectedRevision } = parsed.data;
    const requestHash = sha256Hex(JSON.stringify([jobId, scopeItemId, expectedRevision]));
    // Use the audit event as a receipt, with a separate id namespace for each verified editor.
    const eventId = derivedUuid(`${eventType}:${tenantId}:${actor}:${commandId}`);
    await db.$client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [eventId]);
    const prior = (await db.$client.query<{ eventType: string; requestHash: string | null }>(`SELECT event_type AS "eventType",
      payload->'hashes'->>'requestHash' AS "requestHash" FROM app.audit_event WHERE (tenant_id,id)=($1,$2)`, [tenantId, eventId])).rows[0];
    if (prior) return prior.eventType === eventType && prior.requestHash === requestHash ? new Response(null, { status: 204, headers }) :
      problem("IDEMPOTENCY_CONFLICT", 409);

    await requireLiveJob(db, jobId);
    const row = (await db.$client.query<Progress>(`SELECT stage, revision FROM app.scope_progress
      WHERE (tenant_id,job_id,scope_item_id)=($1,$2,$3)`, [tenantId, jobId, scopeItemId])).rows[0];
    if (!row) return problem("NOT_FOUND", 404);
    if (scopeItemId === await proofScope(job)) return problem("PROOF_REQUIRED", 409);
    if (row.revision !== expectedRevision || row.stage === "complete") return problem("REVISION_CONFLICT", 409);

    const transition = "SELECT app.transition_scope_progress($1,$2,$3,$4,$5,$6)";
    let revision = expectedRevision;
    if (row.stage === "not_started") {
      await db.$client.query(transition, [tenantId, jobId, scopeItemId, revision, "in_progress", "start"]);
      revision++;
    }
    await db.$client.query(transition, [tenantId, jobId, scopeItemId, revision, "complete", "complete"]);
    await appendAuditBatch(db, [{ id: eventId, version: "audit.v1", actorRef: `membership:${actor}`, eventType,
      subjectType: "scope_item", subjectRef: scopeItemId, payload: { references: { commandId, jobId, stage: "complete", revision: String(revision + 1) },
        hashes: { requestHash }, classifications: { action: "operational" } } }]);
    return new Response(null, { status: 204, headers });
  }, request);
}
