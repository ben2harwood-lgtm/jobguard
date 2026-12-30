import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import {
  appendAuditBatch, DEMO_MEMBERSHIP_ID, hasCompleteImage, DEMO_TENANT_ID, EvidenceError, EvidenceService, listConfirmedPracticeScopes,
  ProofApplicationRecords, ProofCommandError, ProofCommandService, readV2JobProofStatement, RequestBindingRefusedError, requireActiveActor,
  practiceProofEvidenceType, v2ProofEditor, WatchdogError, withTenant, type PracticeProofFixture, type TenantTransaction,
} from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { proofQueryV1, v2ProofCommandV1, V2_PILOT_PROOF_MAX_BYTES } from "./contracts.js";
import { DatabaseSyntheticStorage, finalizeFailure, generatePracticePng, ProofApplicationError, proofNotStarted } from "./proof.application.js";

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

/** PILOT-PROOF refusals, in the builder's words. */
export class V2PilotProofError extends Error {
  constructor(readonly code: "V2_PROOF_FILE_TOO_LARGE" | "V2_PROOF_FILE_UNREADABLE" | "V2_PROOF_FILE_EXAMPLE" | "V2_PROOF_STATEMENT_FROZEN"
    | "V2_PROOF_STATEMENT_REQUIRED") {
    super(code === "V2_PROOF_FILE_TOO_LARGE" ? "This photo is too big. Take it again, or choose a smaller one (up to 5 MB)."
      : code === "V2_PROOF_FILE_EXAMPLE" ? "This is the example picture, not a photo of this job. Take a photo of the real work instead."
      : code === "V2_PROOF_FILE_UNREADABLE" ? "This file couldn't be read as a photo. Take a photo of it instead."
      : code === "V2_PROOF_STATEMENT_REQUIRED" ? "Answer the electrical work question first, then add the photo it asks for."
        : "This answer can't change now: the final account is locked, or the proof for this answer is already in.");
  }
}

type Command = z.infer<typeof v2ProofCommandV1>;
/** A pilot builder's own upload is recorded as the begin-upload answer it is (0096 keeps three actions). */
const recordedAction = (action: "select_generated" | "upload_original" | "finalize" | "complete") =>
  action === "upload_original" ? "select_generated" as const : action;
type WriteCommand = Extract<Command, { action: "select_generated" | "upload_original" | "finalize" | "complete" }>;
type Spec = { commandId: string; jobId: string; action: WriteCommand["action"]; requestHash: string };

/** H1 PR-03: each generated original's hash and what it really is. An upload is filed under its own type, never the
 * stage's required type, so a completion photo can't complete the electrical stage as the certificate. */
const GENERATED: ReadonlyMap<string, ReturnType<typeof practiceProofEvidenceType>> = new Map(
  (["completion-photo", "j3-drainage-photo", "electrical-certificate"] as PracticeProofFixture[])
    .map(fixture => [createHash("sha256").update(generatePracticePng(fixture)).digest("hex"), practiceProofEvidenceType(fixture)]));

/** PILOT-PROOF (outside review A7.2): a recognised generated example is never a pilot builder's proof, whichever way it
 * arrives: as their own upload, or as an upload or original that already exists when it is checked or completed. */
export const pilotExample = (sha256: string) => v2PilotProof() && GENERATED.has(sha256.trim());

/** What an original really is: a generated original by its digest; a pilot builder's own file by what they said it is
 * (PILOT-PROOF); anything else is a photo. A completion photo is never a certificate. */
const originalType = (sha256: string, declared?: string | null) =>
  GENERATED.get(sha256.trim()) ?? (declared === "electrical_certificate" ? "electrical_certificate" as const : "completion_photo" as const);

/** Whether a file can meet the stage. In pilot a generated example never can (Codex outside review BA11 P1), so one
 * already on a job never counts as the checked or in-progress proof that would stop the builder attaching their own. */
const meets = (sha256: string, declared: string | null | undefined, requiredType: string | null | undefined) =>
  !pilotExample(sha256) && originalType(sha256, declared) === requiredType;

/** PILOT-PROOF: the pilot deployment (rehearsal and practice keep the generated example only). The database refuses
 * a pilot row outside pilot and a rehearsal row inside it (2363), so this only chooses what to offer. */
export const v2PilotProof = () => process.env.JOBGUARD_ENV === "pilot_no_charge";

/** Each upload's declared kind (PILOT-PROOF), joined wherever an upload's real type is read. */
const DECLARED = "LEFT JOIN app.v2_proof_upload_declaration dk ON (dk.tenant_id,dk.upload_id)=(u.tenant_id,u.id)";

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
/** The request hash a proof command is replayed by. Every key of the final payload is kept, jobId included, as before
 * PILOT-PROOF; only an upload's bytes are left out (it is named by their digest), so earlier commands still replay. */
export function v2ProofRequestHash(jobId: string, hashed: Record<string, unknown>): string {
  const payload: Record<string, unknown> = { jobId, ...hashed };
  return createHash("sha256").update(JSON.stringify(payload, Object.keys(payload).filter(key => payload[key] !== undefined).sort())).digest("hex");
}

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
    if (command.action === "answer_statement") {
      if (!v2PilotProof()) throw new V2ProofError("V2_PROOF_STATEMENT_UNAVAILABLE");
      return this.answer(practice.context, editor, jobId, command);
    }
    // In pilot only a builder's own file can meet the stage; the generated example is for rehearsal and practice.
    if (command.action === "select_generated" && v2PilotProof()) throw new V2ProofError("V2_PROOF_ACTION_UNAVAILABLE");
    if (command.action === "upload_original" && !v2PilotProof()) throw new V2ProofError("V2_PROOF_ACTION_UNAVAILABLE");
    if (command.action === "invalidate") throw new V2ProofError("V2_PROOF_ACTION_UNAVAILABLE");
    if (command.action === "finalize") await this.access.subject(jobId, "upload", command.uploadId);
    if (command.action === "complete") await this.access.subject(jobId, "evidence_or_upload", command.evidenceId);
    // An uploaded file is named in the request hash by its digest, not its bytes.
    const hashed: Record<string, unknown> = command.action === "upload_original"
      ? { ...command, bytesBase64: undefined, sha256: createHash("sha256").update(Buffer.from(command.bytesBase64, "base64")).digest("hex") } : command;
    const spec: Spec = { commandId: command.commandId, jobId, action: command.action, requestHash: v2ProofRequestHash(jobId, hashed) };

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
      answered.response = await this.records.recordIn(db, DEMO_TENANT_ID, { ...spec, action: recordedAction(spec.action), response: await this.project(db, jobId) });
      answered.recorded = true;
    };
    const response = await this.execute(jobId, command, practice, editor, completing).catch(error => { throw asApplicationError(error); });
    if (answered.recorded) return answered.response as Awaited<ReturnType<V2ProofApplication["get"]>>;
    // Only an earlier effect was replayed (no fresh write transaction): record the answer first-writer-wins.
    return withTenant(this.pool, practice.context, async db => {
      await this.bound(db, editor);
      return this.records.recordIn(db, DEMO_TENANT_ID, { ...spec, action: recordedAction(spec.action), response });
    }).catch(error => { throw asApplicationError(error); }) as Promise<Awaited<ReturnType<V2ProofApplication["get"]>>>;
  }

  private linkedSession() {
    if (!this.sessionId) throw new ProofApplicationError("FORBIDDEN");
    return this.sessionId;
  }

  /** PILOT-PROOF: the builder's answer to "does this job include electrical work?", through 2363's V2 writer. Who
   * answered and when is kept there; the audit event naming them is appended in the same transaction, once. */
  private async answer(context: Awaited<ReturnType<PracticeAccess["job"]>>["context"], editor: string, jobId: string,
    command: Extract<Command, { action: "answer_statement" }>) {
    const digest = createHash("sha256").update(this.linkedSession()).digest("hex");
    await withTenant(this.pool, context, async db => {
      await this.bound(db, editor);
      // The routine's own command lock, taken first: a retry that overlaps this one waits here, then sees this answer
      // and appends no second audit event. (Advisory locks nest, so the routine taking it again is a no-op.)
      await db.$client.query("SELECT pg_advisory_xact_lock(hashtextextended('watchdog-command-id:' || $1::text || ':' || $2::text, 0))",
        [DEMO_TENANT_ID, command.commandId]);
      const replay = (await db.$client.query("SELECT 1 FROM app.v2_proof_statement_answer WHERE tenant_id=$1 AND command_id=$2",
        [DEMO_TENANT_ID, command.commandId])).rows[0];
      const result = (await db.$client.query<{ result: { statement: { id: string } } }>("SELECT app.v2_answer_job_proof_statement($1,$2,$3) result",
        [digest, jobId, JSON.stringify(command)])).rows[0]!.result;
      if (replay) return;
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`, eventType: "v2.proof.statement_recorded",
        subjectType: "job", subjectRef: jobId, payload: { references: { commandId: command.commandId, jobId, statementId: result.statement.id },
          classifications: { action: "operational" } } }]);
    }).catch((error: unknown) => {
      const failure = error as { code?: string; message?: string };
      if (failure?.code === "55000") throw new V2PilotProofError("V2_PROOF_STATEMENT_FROZEN");
      throw refusal(error) ?? proofReadFailureOrSelf(error);
    });
    return this.get(jobId);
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
    if (row.job_id !== spec.jobId || row.action !== recordedAction(spec.action) || row.request_hash.trim() !== spec.requestHash) throw new WatchdogError("IDEMPOTENCY_CONFLICT");
    return { response: row.response };
  }

  private audit(db: TenantTransaction, editor: string, spec: Spec) {
    // Main's audit seal admits "completed" events only from its checked operations, so the stage event is "recorded".
    const eventType = spec.action === "select_generated" || spec.action === "upload_original" ? "v2.proof.upload_started" : spec.action === "finalize" ? "v2.proof.upload_finalized" : "v2.proof.stage_recorded";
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
    const open = (await db.$client.query<{ id: string; state: string; expired: boolean; expected_sha256: string; declared_type: string | null }>(
      `SELECT u.id,u.state,u.expires_at<=clock_timestamp() expired,u.expected_sha256,dk.declared_type FROM app.evidence_upload u ${DECLARED}
       WHERE u.tenant_id=$1 AND u.job_id=$2 AND u.scope_item_id=$3
       AND u.id<>$4 AND u.state IN ('pending','quarantined') ORDER BY u.id FOR UPDATE OF u`, [DEMO_TENANT_ID, jobId, scopeItemId, newUploadId])).rows;
    // A live pilot upload in quarantine must finish first, even after the required proof changes.
    // Otherwise the new file can hide it while the final-account lock still refuses the job.
    if (v2PilotProof() && open.some(row => !row.expired && row.state === "quarantined" && !pilotExample(row.expected_sha256)))
      throw new V2ProofError("V2_PROOF_UPLOAD_IN_PROGRESS");
    if (open.some(row => !row.expired && meets(row.expected_sha256, row.declared_type, requiredType))) throw new V2ProofError("V2_PROOF_UPLOAD_IN_PROGRESS");
    // #1383 desktop Codex P2 (7707691418): a stale tab that still offers Attach after another tab replaced, checked and
    // completed the stage must not hide that checked proof behind a new pending upload (which would also block the
    // final-account lock). A checked, still-valid file of the required kind refuses a new attach, re-read here in the
    // upload's own transaction; a checked file of the wrong kind still doesn't (#1386).
    const checked = (await db.$client.query<{ expected_sha256: string; declared_type: string | null }>(
      `SELECT u.expected_sha256,dk.declared_type FROM app.evidence_upload u JOIN app.evidence_object e ON (e.tenant_id,e.upload_id)=(u.tenant_id,u.id)
       ${DECLARED} WHERE u.tenant_id=$1 AND u.job_id=$2 AND u.scope_item_id=$3 AND u.id<>$4 AND u.state='verified' AND e.kind='original'
       AND NOT EXISTS (SELECT 1 FROM app.evidence_invalidation i WHERE (i.tenant_id,i.evidence_id)=(e.tenant_id,e.id))`,
      [DEMO_TENANT_ID, jobId, scopeItemId, newUploadId])).rows;
    if (checked.some(row => meets(row.expected_sha256, row.declared_type, requiredType))) throw new V2ProofError("V2_PROOF_ALREADY_CHECKED");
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
    if (!job) throw proofNotStarted();
    const scope = (await listConfirmedPracticeScopes(db, DEMO_TENANT_ID, jobId, 1))[0];
    if (!scope) throw proofNotStarted();
    // H1 PR-04/BL-05: an upload that was refused, or that ran past its expiry before its check finished, can never be
    // checked again, so the builder may attach a new image instead of being stuck behind it.
    const uploads = (await db.$client.query<{ id: string; state: string; object_version_id: string; evidence_id: string | null; expected_sha256: string; replaceable: boolean; declared_type: string | null }>(
      `SELECT u.id,u.state,COALESCE(u.object_version_id,s.object_version_id) object_version_id,e.id evidence_id,u.expected_sha256,dk.declared_type,
         (u.state='rejected' OR (u.state IN ('pending','quarantined') AND u.expires_at<=clock_timestamp())) replaceable FROM app.evidence_upload u
       LEFT JOIN app.synthetic_evidence_original s ON(s.tenant_id,s.upload_id)=(u.tenant_id,u.id)
       LEFT JOIN app.evidence_object e ON(e.tenant_id,e.upload_id)=(u.tenant_id,u.id) ${DECLARED}
       WHERE u.tenant_id=$1 AND u.job_id=$2 AND u.scope_item_id=$3 ORDER BY u.created_at DESC`, [DEMO_TENANT_ID, jobId, scope.id])).rows;
    // H1 PR-05: the newest file of the kind the stage needs, else the newest of any kind, so a newer wrong file never
    // hides the one that can complete the stage.
    // Codex outside review BA11 P1: in pilot a generated example already on the job is left out, so the builder is asked
    // for their own file as if none had been added (it stays recorded, and can never complete the stage).
    const own = uploads.filter(row => !pilotExample(row.expected_sha256));
    const interrupted = v2PilotProof() ? own.find(row => row.state === "quarantined" && !row.replaceable) : undefined;
    const upload = interrupted ?? own.find(row => meets(row.expected_sha256, row.declared_type, requiredType)) ?? own[0];
    // Outside review A7.1: the file the stage was completed with, so a stage needing review asks for a different one.
    const completion = (await db.$client.query<{ id: string; review: boolean; evidence_id: string | null }>(
      `SELECT s.id,(SELECT l.evidence_id FROM app.evidence_link l WHERE (l.tenant_id,l.id)=(s.tenant_id,s.evidence_link_id)) evidence_id,EXISTS(SELECT 1 FROM app.stage_review_event r WHERE (r.tenant_id,r.stage_completion_id)=(s.tenant_id,s.id)) review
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
        matchesRequirement: meets(upload.expected_sha256, upload.declared_type, requiredType), replaceable: upload.replaceable,
        // PILOT-PROOF: the builder's own file. The app has not checked what it shows ("added by you").
        addedByBuilder: upload.declared_type !== null, declaredType: upload.declared_type } : null,
      pilotProof: v2PilotProof(),
      completion: completion ? { id: completion.id, reviewRequired: completion.review, evidenceId: completion.evidence_id } : null,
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
    if (command.action === "upload_original") {
      // PILOT-PROOF: the builder's own photo, filed under what they said it is. The same checks as the generated
      // example: one live upload of the kind the stage needs at a time (a double tap is refused), an expired one is
      // retired so it never leaves the builder stuck, and a checked file of the needed kind refuses another.
      const current = await this.get(jobId);
      if (command.scopeItemId !== current.scopeItemId) throw new ProofApplicationError("NOT_FOUND");
      // The question comes first, and the file is filed as what this answer needs: adding a photo before answering
      // would fix the stage to the certificate, and the answer could then no longer change (the 22 Dec walk).
      if (!current.statement || command.declaredType !== current.requiredEvidenceType) throw new V2PilotProofError("V2_PROOF_STATEMENT_REQUIRED");
      const bytes = Buffer.from(command.bytesBase64, "base64");
      if (!bytes.length || bytes.length > V2_PILOT_PROOF_MAX_BYTES) throw new V2PilotProofError("V2_PROOF_FILE_TOO_LARGE");
      if (!await hasCompleteImage(bytes, command.contentType)) throw new V2PilotProofError("V2_PROOF_FILE_UNREADABLE");
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (pilotExample(digest)) throw new V2PilotProofError("V2_PROOF_FILE_EXAMPLE");
      await this.evidence.beginUpload(practice.context, { id: command.commandId, jobId, scopeItemId: command.scopeItemId,
        expectedSha256: digest, contentType: command.contentType, maximumBytes: bytes.length, retentionClass: "standard_evidence",
        expiresAt: new Date(Date.now() + 3600000) }, async (db, upload) => {
        await this.bound(db, editor);
        const retired = await this.retireExpired(db, editor, jobId, command.scopeItemId, upload.id,
          current.requiredEvidenceType ?? "electrical_certificate");
        const version = await this.storage.putOriginal(upload.objectKey, command.contentType, bytes, digest);
        await db.$client.query(`INSERT INTO app.synthetic_evidence_original(tenant_id,upload_id,job_id,scope_item_id,object_key,object_version_id,environment,content_type,bytes)
          VALUES($1,$2,$3,$4,$5,$6,'pilot_no_charge',$7,$8) ON CONFLICT(tenant_id,upload_id) DO NOTHING`,
        [DEMO_TENANT_ID, upload.id, jobId, command.scopeItemId, upload.objectKey, version, command.contentType, bytes]);
        // A replayed upload runs this again; its declaration was written the first time.
        if (!(await db.$client.query("SELECT 1 FROM app.v2_proof_upload_declaration WHERE tenant_id=$1 AND upload_id=$2", [DEMO_TENANT_ID, upload.id])).rows[0]) {
          await db.$client.query(`INSERT INTO app.v2_proof_upload_declaration(tenant_id,upload_id,job_id,declared_type,editor_membership_id)
            VALUES($1,$2,$3,$4,$5)`, [DEMO_TENANT_ID, upload.id, jobId, command.declaredType, editor]);
        }
        if (retired.length) await appendAuditBatch(db, retired);
        await completing(db);
      });
      return this.get(jobId);
    }
    if (command.action === "finalize") {
      await this.get(jobId);
      const expected = (await withTenant(this.pool, practice.context, async db => {
        await this.bound(db, editor);
        return db.$client.query<{ expected_sha256: string; declared_type: string | null }>(
          `SELECT u.expected_sha256,dk.declared_type FROM app.evidence_upload u ${DECLARED} WHERE u.tenant_id=$1 AND u.job_id=$2 AND u.id=$3`,
          [DEMO_TENANT_ID, jobId, command.uploadId]);
      })).rows[0];
      if (!expected) throw new ProofApplicationError("NOT_FOUND");
      if (pilotExample(expected.expected_sha256)) throw new V2PilotProofError("V2_PROOF_FILE_EXAMPLE");
      try {
        await this.evidence.finalize(practice.context, { commandId: command.commandId, uploadId: command.uploadId,
          objectVersionId: command.objectVersionId, evidenceType: originalType(expected.expected_sha256, expected.declared_type) }, completing,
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
    const original = (await withTenant(this.pool, practice.context, db => db.$client.query<{ sha256: string; declared_type: string | null }>(
      `SELECT e.sha256,dk.declared_type FROM app.evidence_object e LEFT JOIN app.v2_proof_upload_declaration dk ON (dk.tenant_id,dk.upload_id)=(e.tenant_id,e.upload_id)
       WHERE e.tenant_id=$1 AND e.job_id=$2 AND (e.id=$3 OR e.upload_id=$3) AND e.kind='original'`,
      [DEMO_TENANT_ID, jobId, command.evidenceId]))).rows[0];
    if (original && pilotExample(original.sha256)) throw new V2PilotProofError("V2_PROOF_FILE_EXAMPLE");
    if (original && originalType(original.sha256, original.declared_type) !== (current.requiredEvidenceType ?? "electrical_certificate")) {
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

/** A read refusal from 2136 inside the answer becomes the route's own code; anything else is rethrown. */
function proofReadFailureOrSelf(error: unknown): never {
  const failure = error as { code?: string; message?: string };
  if (failure?.code === "42501" && (failure.message === "NOT_FOUND" || failure.message === "FORBIDDEN")) throw new ProofApplicationError(failure.message);
  throw error;
}

/** The mirror refuses with 42501 and NOT_FOUND or FORBIDDEN, as 0734 does; answer those as the route's own codes. */
function proofReadFailure(error: unknown): never {
  const failure = error as { code?: string; message?: string };
  if (failure?.code === "42501" && (failure.message === "NOT_FOUND" || failure.message === "FORBIDDEN")) throw new ProofApplicationError(failure.message);
  throw error;
}
