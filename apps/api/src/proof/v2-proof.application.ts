import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import {
  appendAuditBatch, DEMO_MEMBERSHIP_ID, DEMO_TENANT_ID, EvidenceError, EvidenceService, listConfirmedPracticeScopes,
  ProofApplicationRecords, ProofCommandError, ProofCommandService, readV2JobProofStatement, RequestBindingRefusedError, requireActiveActor,
  practiceProofEvidenceType, v2ProofEditor, WatchdogError, withTenant, type PracticeProofFixture, type TenantTransaction,
} from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { proofQueryV1, v2ProofCommandV1 } from "./contracts.js";
import { DatabaseSyntheticStorage, finalizeFailure, generatePracticePng, ProofApplicationError } from "./proof.application.js";

/** The answer on V2 when the builder says the job has no electrical work (Q81 option A). */
export const V2_PROOF_STATEMENT_REFUSED = "On the practice V2 stack, record an electrical certificate photo instead.";

export class V2ProofError extends Error {
  constructor(readonly code: "V2_PROOF_STATEMENT_UNAVAILABLE" | "V2_PROOF_ACTION_UNAVAILABLE" | "V2_PROOF_UPLOAD_IN_PROGRESS"
    | "V2_PROOF_ALREADY_CHECKED") {
    super(code === "V2_PROOF_STATEMENT_UNAVAILABLE" ? V2_PROOF_STATEMENT_REFUSED
      : code === "V2_PROOF_UPLOAD_IN_PROGRESS" ? "An image is already being attached here. Check it, or wait until it runs out of time."
      : code === "V2_PROOF_ALREADY_CHECKED" ? "This stage already has a checked file of the kind it needs, so nothing new was attached. The latest state is shown."
        : "Not on the practice V2 stack yet.");
  }
}

type Command = z.infer<typeof v2ProofCommandV1>;
type WriteCommand = Extract<Command, { action: "select_generated" | "finalize" | "complete" }>;
type Spec = { commandId: string; jobId: string; action: WriteCommand["action"]; requestHash: string };

/** H1 PR-03: each generated original's hash and what it really is. An upload is filed under its own type, never the
 * stage's required type, so a completion photo can't complete the electrical stage as the certificate. */
const GENERATED: ReadonlyMap<string, ReturnType<typeof practiceProofEvidenceType>> = new Map(
  (["completion-photo", "j3-drainage-photo", "electrical-certificate"] as PracticeProofFixture[])
    .map(fixture => [createHash("sha256").update(generatePracticePng(fixture)).digest("hex"), practiceProofEvidenceType(fixture)]));

/** What a generated original really is, by its digest; anything else is a photo. */
const originalType = (sha256: string) => GENERATED.get(sha256.trim()) ?? "completion_photo";

/**
 * V2-AUTH-1 (Q81): the job proof read, progress photo and site-complete commands for a linked V2
 * builder. Main's ProofApplication is unchanged; on the local V2 stack the proof route uses this
 * instead, because main's requirement read (0734) refuses a linked session by design.
 *
 * - The read is migration 2136's V2 mirror of 0734's job_proof_requirement.
 * - Each write has one command boundary here. The builder's real membership is resolved from their
 *   verified linked credential and bound firm (app.v2_work_plan_editor), and it is checked again inside
 *   the transaction that writes, so a revoked or expired session commits nothing. A replay re-checks
 *   it, in the transaction that reads the earlier receipt, before that receipt is returned.
 * - Each write appends a `v2.proof.*` audit event naming that real membership. Main's proof services
 *   still require the practice tenant's own member, so they are given the shared practice membership,
 *   as everywhere else on the practice stack. Main's canonical proof.completed event names the real
 *   membership too (H1 PR-01).
 * - "No electrical work" can't be answered here: main's statement writer runs only on the demo
 *   database, so V2 refuses it and asks for an electrical certificate photo.
 */
export class V2ProofApplication {
  private readonly access: PracticeAccess;
  private readonly storage: DatabaseSyntheticStorage;
  private readonly evidence: EvidenceService;
  private readonly commands: ProofCommandService;
  private readonly records: ProofApplicationRecords;

  constructor(private readonly pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.storage = new DatabaseSyntheticStorage(pool, sessionId);
    this.evidence = new EvidenceService(pool, this.storage);
    this.commands = new ProofCommandService(pool, this.storage);
    this.records = new ProofApplicationRecords(pool);
  }

  async get(jobIdRaw: unknown) {
    const practice = await this.access.job(jobIdRaw);
    const parsed = proofQueryV1.safeParse({ jobId: jobIdRaw });
    if (!parsed.success) throw new ProofApplicationError("INVALID_COMMAND");
    return withTenant(this.pool, practice.context, db => this.project(db, parsed.data.jobId));
  }

  async command(jobId: string, raw: unknown) {
    const practice = await this.access.job(jobId);
    const parsed = v2ProofCommandV1.safeParse(raw);
    if (!parsed.success || !proofQueryV1.safeParse({ jobId }).success) throw new ProofApplicationError("INVALID_COMMAND");
    const command = parsed.data;
    const editor = await withTenant(this.pool, practice.context, db => this.editor(db));
    if (command.action === "answer_statement") throw new V2ProofError("V2_PROOF_STATEMENT_UNAVAILABLE");
    if (command.action === "invalidate") throw new V2ProofError("V2_PROOF_ACTION_UNAVAILABLE");
    if (command.action === "finalize") await this.access.subject(jobId, "upload", command.uploadId);
    if (command.action === "complete") await this.access.subject(jobId, "evidence_or_upload", command.evidenceId);
    const spec: Spec = { commandId: command.commandId, jobId, action: command.action,
      requestHash: createHash("sha256").update(JSON.stringify({ jobId, ...command }, Object.keys({ jobId, ...command }).sort())).digest("hex") };

    const recorded = await this.replay(practice.context, editor, spec);
    if (recorded) return recorded.response as Awaited<ReturnType<V2ProofApplication["get"]>>;
    // As main: the answer is recorded in the transaction that completes the command, together with the
    // binding re-check and the audit event naming the real membership.
    const answered: { response?: unknown; recorded?: true } = {};
    const completing = async (db: TenantTransaction) => {
      await this.bound(db, editor);
      // H1 PR-05 (AUTH-1 desktop Codex P2): a press that overlapped this one may have completed the same command while
      // this transaction waited for the job's proof lock (beginUpload replays its upload and runs this again). Its answer
      // is then the answer, and its audit event is the only one.
      const earlier = await this.answered(db, spec);
      if (earlier) { answered.response = earlier.response; answered.recorded = true; return; }
      await this.audit(db, editor, spec);
      answered.response = await this.records.recordIn(db, DEMO_TENANT_ID, { ...spec, response: await this.project(db, jobId) });
      answered.recorded = true;
    };
    const response = await this.execute(jobId, command, practice, editor, completing).catch(error => { throw asApplicationError(error); });
    if (answered.recorded) return answered.response as Awaited<ReturnType<V2ProofApplication["get"]>>;
    // Only an earlier effect was replayed (no fresh write transaction): record the answer first-writer-wins.
    return withTenant(this.pool, practice.context, async db => {
      await this.bound(db, editor);
      return this.records.recordIn(db, DEMO_TENANT_ID, { ...spec, response });
    }).catch(error => { throw asApplicationError(error); }) as Promise<Awaited<ReturnType<V2ProofApplication["get"]>>>;
  }

  private linkedSession() {
    if (!this.sessionId) throw new ProofApplicationError("FORBIDDEN");
    return this.sessionId;
  }

  /** The signed-in builder's real membership, from their verified linked credential and bound firm. */
  private async editor(db: TenantTransaction) {
    const editor = await v2ProofEditor(db, this.linkedSession());
    if (!editor) throw new ProofApplicationError("FORBIDDEN");
    return editor;
  }

  /** The binding still holds, for the same member, inside this transaction. A revoked or expired credential makes the
   * database refuse with an authorization SQLSTATE (28000 or 42501); that is a refusal too, not an invalid proof. */
  private async bound(db: TenantTransaction, editor: string) {
    const current = await this.editor(db).catch((error: unknown) => { throw refusal(error) ?? error; });
    if (current !== editor) throw new ProofApplicationError("FORBIDDEN");
  }

  /** The recorded first answer, read only after the binding is re-checked in the same transaction. */
  private replay(context: Awaited<ReturnType<PracticeAccess["job"]>>["context"], editor: string, spec: Spec) {
    return withTenant(this.pool, context, async db => {
      await this.bound(db, editor);
      await requireActiveActor(db, context.tenantId, DEMO_MEMBERSHIP_ID);
      return this.answered(db, spec);
    });
  }

  /** The answer already recorded for this command, read inside the transaction that would complete it. */
  private async answered(db: TenantTransaction, spec: Spec) {
    const row = (await db.$client.query<{ job_id: string; action: string; request_hash: string; response: unknown }>(
      "SELECT job_id,action,request_hash,response FROM app.proof_application_response WHERE tenant_id=$1 AND command_id=$2",
      [DEMO_TENANT_ID, spec.commandId])).rows[0];
    if (!row) return null;
    if (row.job_id !== spec.jobId || row.action !== spec.action || row.request_hash.trim() !== spec.requestHash) throw new WatchdogError("IDEMPOTENCY_CONFLICT");
    return { response: row.response };
  }

  private audit(db: TenantTransaction, editor: string, spec: Spec) {
    // Main's audit seal admits "completed" events only from its checked operations, so the stage event is "recorded".
    const eventType = spec.action === "select_generated" ? "v2.proof.upload_started" : spec.action === "finalize" ? "v2.proof.upload_finalized" : "v2.proof.stage_recorded";
    return appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`, eventType,
      subjectType: "job", subjectRef: spec.jobId,
      payload: { references: { commandId: spec.commandId, jobId: spec.jobId, action: spec.action }, hashes: { request: spec.requestHash },
        classifications: { action: "operational" } } }]);
  }

  /**
   * H1 PR-04 (#1383 desktop Codex P1): before a new image is attached, an earlier upload for this stage that is still
   * live refuses it (a lost answer retried under a new command id must not hide the first), and one that ran past its
   * expiry is retired as refused, with an audit event, in the same transaction. A retired upload no longer counts as
   * in progress, so it can't block the final-account lock (0735 refuses every quarantined upload).
   */
  private async retireExpired(db: TenantTransaction, editor: string, jobId: string, scopeItemId: string, newUploadId: string,
    requiredType: string) {
    const open = (await db.$client.query<{ id: string; expired: boolean; expected_sha256: string }>(
      `SELECT id,expires_at<=clock_timestamp() expired,expected_sha256 FROM app.evidence_upload WHERE tenant_id=$1 AND job_id=$2 AND scope_item_id=$3
       AND id<>$4 AND state IN ('pending','quarantined') ORDER BY id FOR UPDATE`, [DEMO_TENANT_ID, jobId, scopeItemId, newUploadId])).rows;
    // #1386: a live upload of the wrong kind of file never blocks attaching the right one (it stays recorded as it is).
    if (open.some(row => !row.expired && originalType(row.expected_sha256) === requiredType)) throw new V2ProofError("V2_PROOF_UPLOAD_IN_PROGRESS");
    // #1383 desktop Codex P2 (7707691418): a stale tab that still offers Attach after another tab replaced, checked and
    // completed the stage must not hide that checked proof behind a new pending upload (which would also block the
    // final-account lock). A checked, still-valid file of the required kind refuses a new attach, re-read here in the
    // upload's own transaction; a checked file of the wrong kind still doesn't (#1386).
    const checked = (await db.$client.query<{ expected_sha256: string }>(
      `SELECT u.expected_sha256 FROM app.evidence_upload u JOIN app.evidence_object e ON (e.tenant_id,e.upload_id)=(u.tenant_id,u.id)
       WHERE u.tenant_id=$1 AND u.job_id=$2 AND u.scope_item_id=$3 AND u.id<>$4 AND u.state='verified' AND e.kind='original'
       AND NOT EXISTS (SELECT 1 FROM app.evidence_invalidation i WHERE (i.tenant_id,i.evidence_id)=(e.tenant_id,e.id))`,
      [DEMO_TENANT_ID, jobId, scopeItemId, newUploadId])).rows;
    if (checked.some(row => originalType(row.expected_sha256) === requiredType)) throw new V2ProofError("V2_PROOF_ALREADY_CHECKED");
    const expired = open.filter(row => row.expired);
    if (!expired.length) return [];
    await db.$client.query(`UPDATE app.evidence_upload SET state='rejected',rejection_code='expired_replaced'
      WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND state IN ('pending','quarantined')`, [DEMO_TENANT_ID, expired.map(row => row.id)]);
    // Desktop Codex round 2 P3: the caller appends these after the replacement original is saved, so the audit lock is
    // taken last, alongside the upload-start event, and not held while storage is written.
    return expired.map(row => ({ id: randomUUID(), version: "audit.v1" as const, actorRef: `membership:${editor}`,
      eventType: "v2.proof.upload_retired", subjectType: "job", subjectRef: jobId,
      payload: { references: { jobId, uploadId: row.id, replacedBy: newUploadId, rejectionCode: "expired_replaced" }, classifications: { action: "operational" as const } } }));
  }

  /** Main's proof view (ProofApplication.project), with the requirement read from the V2 mirror. */
  private async project(db: TenantTransaction, jobId: string) {
    const statement = await readV2JobProofStatement(db, this.linkedSession(), jobId).catch(proofReadFailure);
    const requiredType = statement.requiredEvidenceType, stage = statement.stage;
    const job = (await db.$client.query("SELECT 1 FROM app.job j WHERE j.tenant_id=$1 AND j.id=$2", [DEMO_TENANT_ID, jobId])).rows[0];
    if (!job) throw new ProofApplicationError("NOT_FOUND");
    const scope = (await listConfirmedPracticeScopes(db, DEMO_TENANT_ID, jobId, 1))[0];
    if (!scope) throw new ProofApplicationError("NOT_FOUND");
    // H1 PR-04/BL-05: an upload that was refused, or that ran past its expiry before its check finished, can never be
    // checked again, so the builder may attach a new image instead of being stuck behind it.
    const uploads = (await db.$client.query<{ id: string; state: string; object_version_id: string; evidence_id: string | null; expected_sha256: string; replaceable: boolean }>(
      `SELECT u.id,u.state,COALESCE(u.object_version_id,s.object_version_id) object_version_id,e.id evidence_id,u.expected_sha256,
         (u.state='rejected' OR (u.state IN ('pending','quarantined') AND u.expires_at<=clock_timestamp())) replaceable FROM app.evidence_upload u
       LEFT JOIN app.synthetic_evidence_original s ON(s.tenant_id,s.upload_id)=(u.tenant_id,u.id)
       LEFT JOIN app.evidence_object e ON(e.tenant_id,e.upload_id)=(u.tenant_id,u.id)
       WHERE u.tenant_id=$1 AND u.job_id=$2 AND u.scope_item_id=$3 ORDER BY u.created_at DESC`, [DEMO_TENANT_ID, jobId, scope.id])).rows;
    // H1 PR-05: the newest file of the kind the stage needs, else the newest of any kind, so a newer wrong file never
    // hides the one that can complete the stage.
    const upload = uploads.find(row => originalType(row.expected_sha256) === requiredType) ?? uploads[0];
    const completion = (await db.$client.query<{ id: string; review: boolean }>(
      `SELECT s.id,EXISTS(SELECT 1 FROM app.stage_review_event r WHERE (r.tenant_id,r.stage_completion_id)=(s.tenant_id,s.id)) review
       FROM app.stage_completion s WHERE s.tenant_id=$1 AND s.job_id=$2 AND s.scope_item_id=$3 AND s.stage=$4
       AND NOT EXISTS(SELECT 1 FROM app.stage_completion next WHERE (next.tenant_id,next.supersedes_completion_id)=(s.tenant_id,s.id))`,
      [DEMO_TENANT_ID, jobId, scope.id, stage])).rows[0];
    const decision = (await db.$client.query<{ id: string }>(
      `SELECT d.id FROM app.decision d JOIN app.job_finding f ON(f.tenant_id,f.decision_id)=(d.tenant_id,d.id)
       WHERE d.tenant_id=$1 AND f.job_id=$2 AND f.subject_ref=$3 ORDER BY f.created_at DESC LIMIT 1`,
      [DEMO_TENANT_ID, jobId, `${scope.id}:${requiredType}`])).rows[0];
    return { version: "practice-proof-view.v1", environment: "synthetic_demo", jobId, scopeItemId: scope.id, ...statement,
      requiredEvidenceType: requiredType,
      // The generated example that can meet the requirement; the screen attaches this one.
      generatedFixture: requiredType === "completion_photo" ? "completion-photo" as const : "electrical-certificate" as const,
      // #1386 review: whether the attached original is what the stage needs, so a builder who attached the wrong one can
      // attach the right one (the first stays recorded). H1 PR-04/BL-05: replaceable when it can never be checked again.
      upload: upload ? { id: upload.id, state: upload.state, objectVersionId: upload.object_version_id, evidenceId: upload.evidence_id,
        matchesRequirement: originalType(upload.expected_sha256) === requiredType, replaceable: upload.replaceable } : null,
      completion: completion ? { id: completion.id, reviewRequired: completion.review } : null,
      decisionId: decision?.id ?? null, mandatoryDecisionCount: completion && !completion.review ? 0 : 1, realExternalActions: 0 };
  }

  /** Main's three live-only writes (ProofApplication.execute), with the V2 read and the binding re-check. */
  private async execute(jobId: string, command: WriteCommand, practice: Awaited<ReturnType<PracticeAccess["job"]>>, editor: string,
    completing: (db: TenantTransaction) => Promise<void>) {
    if (command.action === "select_generated") {
      const current = await this.get(jobId);
      if (command.scopeItemId !== current.scopeItemId) throw new ProofApplicationError("NOT_FOUND");
      const bytes = generatePracticePng(command.fixture), digest = createHash("sha256").update(bytes).digest("hex");
      await this.evidence.beginUpload(practice.context, { id: command.commandId, jobId, scopeItemId: command.scopeItemId,
        expectedSha256: digest, contentType: "image/png", maximumBytes: bytes.length, retentionClass: "standard_evidence",
        expiresAt: new Date(Date.now() + 3600000) }, async (db, upload) => {
        // A replayed upload runs this too: the binding is checked in the transaction either way.
        await this.bound(db, editor);
        const retired = await this.retireExpired(db, editor, jobId, command.scopeItemId, upload.id,
          current.requiredEvidenceType ?? "electrical_certificate");
        const version = await this.storage.putGenerated(upload.objectKey, bytes, digest);
        await db.$client.query(`INSERT INTO app.synthetic_evidence_original(tenant_id,upload_id,job_id,scope_item_id,object_key,object_version_id,environment,content_type,bytes)
          VALUES($1,$2,$3,$4,$5,$6,'synthetic_demo','image/png',$7) ON CONFLICT(tenant_id,upload_id) DO NOTHING`,
        [DEMO_TENANT_ID, upload.id, jobId, command.scopeItemId, upload.objectKey, version, bytes]);
        if (retired.length) await appendAuditBatch(db, retired);
        await completing(db);
      });
      return this.get(jobId);
    }
    if (command.action === "finalize") {
      await this.get(jobId);
      const expected = (await withTenant(this.pool, practice.context, async db => {
        await this.bound(db, editor);
        return db.$client.query<{ expected_sha256: string }>("SELECT expected_sha256 FROM app.evidence_upload WHERE tenant_id=$1 AND job_id=$2 AND id=$3",
          [DEMO_TENANT_ID, jobId, command.uploadId]);
      })).rows[0];
      if (!expected) throw new ProofApplicationError("NOT_FOUND");
      try {
        await this.evidence.finalize(practice.context, { commandId: command.commandId, uploadId: command.uploadId,
          objectVersionId: command.objectVersionId, evidenceType: originalType(expected.expected_sha256) }, completing,
          // Desktop Codex P1: every transaction that changes the upload re-checks the binding, not only the registering one.
          db => this.bound(db, editor));
      } catch (error) { throw error instanceof ProofApplicationError ? error : refusal(error) ?? finalizeFailure(error); }
      return this.get(jobId);
    }
    const current = await this.get(jobId);
    if (command.scopeItemId !== current.scopeItemId) throw new ProofApplicationError("NOT_FOUND");
    // #1386 review P2: a fresh completion checks the immutable original's own digest, not the stored type, so a photo
    // verified before PR-03 under the certificate's type can't complete the electrical stage. A replay returned its
    // receipt before this point, so historical completions are unchanged.
    const original = (await withTenant(this.pool, practice.context, db => db.$client.query<{ sha256: string }>(
      "SELECT sha256 FROM app.evidence_object WHERE tenant_id=$1 AND job_id=$2 AND (id=$3 OR upload_id=$3) AND kind='original'",
      [DEMO_TENANT_ID, jobId, command.evidenceId]))).rows[0];
    if (original && originalType(original.sha256) !== (current.requiredEvidenceType ?? "electrical_certificate")) {
      throw new ProofApplicationError("PROOF_INVALID");
    }
    try {
      await this.commands.complete(practice.context, { version: "proof.complete.v1", commandId: command.commandId,
        actorMembershipId: DEMO_MEMBERSHIP_ID, jobId, scopeItemId: command.scopeItemId, stage: current.stage ?? "electrical-stage",
        evidenceId: command.evidenceId, requiredEvidenceType: current.requiredEvidenceType ?? "electrical_certificate",
        decisionId: null, deriveDecision: true }, completing, editor);
    } catch (error) {
      if (error instanceof ProofApplicationError) throw error;
      if (error instanceof ProofCommandError) {
        if (error.code === "COMMAND_CONFLICT") throw new WatchdogError("IDEMPOTENCY_CONFLICT");
        throw new ProofApplicationError(error.code === "FORBIDDEN" ? "FORBIDDEN" : "PROOF_INVALID");
      }
      throw error;
    }
    return this.get(jobId);
  }
}

/** A credential revoked or expired mid-command: the request binding of a later transaction refuses it, or the database
 * does with an authorization SQLSTATE. Either is a refusal, never an invalid proof. */
function refusal(error: unknown) {
  const code = (error as { code?: unknown })?.code;
  return error instanceof RequestBindingRefusedError || code === "28000" || code === "42501"
    ? new ProofApplicationError("FORBIDDEN") : undefined;
}

function asApplicationError(error: unknown) {
  if ((error instanceof ProofCommandError || error instanceof EvidenceError) && error.code === "COMMAND_CONFLICT") return new WatchdogError("IDEMPOTENCY_CONFLICT");
  if (error instanceof ProofCommandError && error.code === "FORBIDDEN") return new ProofApplicationError("FORBIDDEN");
  return error;
}

/** The mirror refuses with 42501 and NOT_FOUND or FORBIDDEN, as 0734 does; answer those as the route's own codes. */
function proofReadFailure(error: unknown): never {
  const failure = error as { code?: string; message?: string };
  if (failure?.code === "42501" && (failure.message === "NOT_FOUND" || failure.message === "FORBIDDEN")) throw new ProofApplicationError(failure.message);
  throw error;
}
