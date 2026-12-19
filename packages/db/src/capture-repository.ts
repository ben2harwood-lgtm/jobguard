import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { browserLocalDictationAcquisitionV1, deepgramTranscriptSourceV1, jobRecordProposalV1, type JobRecordProposal } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { SpeechAudioError } from "./speech-audio.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

export class CaptureConflictError extends Error { readonly code = "CAPTURE_ID_REUSED"; }
export type PersistCapture = { practiceSessionDigest?: string; captureId: string; text: string; sourceKind?: "text"|"browser_local_transcript"|"hosted_transcript"; unsureSpans?: {start:number;end:number}[]; acquisition?: Record<string,unknown>|null; proposal: JobRecordProposal; promptVersion: string; schemaVersion: string; model: string };

// 0586 permits "audio" with zero stored audio bytes. The metadata distinguishes hosted words
// from legacy audio, and binds a retry to the same uncertain figures without copying any words.
function storedSource(input: Omit<PersistCapture, "proposal">) {
  if (input.sourceKind === "hosted_transcript") {
    return { kind: "audio", acquisition: { contractVersion: "hosted_transcript_v1", audioStored: false,
      spansSha256: createHash("sha256").update(JSON.stringify(input.unsureSpans ?? [])).digest("hex") } };
  }
  return { kind: input.sourceKind ?? "text",
    acquisition: input.acquisition == null ? null : browserLocalDictationAcquisitionV1.parse(input.acquisition) };
}

export class CaptureRepository {
  constructor(private readonly pool: Pool) {}
  /** RT-FIX-19: an exact retry (same practice session, text, source kind, acquisition metadata and pinned versions)
   * finds the stored capture, so the caller replays it before drafting again; a later parser revision may draft a
   * different proposal from the same words. Anything else returns null, and persist decides as strictly as before. */
  async findExactRetry(context: VerifiedTenantContext, input: Omit<PersistCapture, "proposal">) {
    const hash = createHash("sha256").update(Buffer.from(input.text, "utf8")).digest("hex");
    return withTenant(this.pool, context, async (db) => {
      if (input.practiceSessionDigest) {
        const auth = (await db.$client.query("SELECT * FROM app.authenticate_practice_session($1)", [input.practiceSessionDigest])).rows[0];
        if (!auth || auth.tenant_id !== context.tenantId) throw new PracticeAccessError("UNAUTHENTICATED");
      }
      await db.$client.query("SELECT pg_advisory_xact_lock(hashtext($1::uuid::text),hashtext('capture:' || $2::uuid::text))", [context.tenantId, input.captureId]);
      // The same acquisition comparison as persist: the retired raw field is never stored, so it never decides a replay.
      const { kind, acquisition } = storedSource(input);
      const existing = (await db.$client.query(`SELECT p.*,s.content_text,s.kind AS source_kind,
        (s.acquisition_metadata - 'rawFinalText') IS NOT DISTINCT FROM $3::jsonb AS acquisition_matches
        FROM app.job_record_proposal p JOIN app.capture_source s ON (s.tenant_id,s.id)=(p.tenant_id,p.source_id)
        WHERE p.tenant_id=$1 AND p.capture_id=$2`, [context.tenantId, input.captureId, acquisition])).rows[0];
      if (!existing) return null;
      if (input.practiceSessionDigest) {
        const owner = (await db.$client.query("SELECT 1 FROM app.job WHERE tenant_id=$1 AND id=$2 AND practice_session_digest=$3", [context.tenantId, existing.job_id, input.practiceSessionDigest])).rows[0];
        if (!owner) return null;
      }
      const exact = existing.source_sha256 === hash && existing.content_text === input.text && existing.source_kind === kind
        && existing.acquisition_matches && existing.prompt_version === input.promptVersion && existing.schema_version === input.schemaVersion
        && existing.model === input.model;
      return exact ? existing : null;
    });
  }
  async persist(context: VerifiedTenantContext, input: PersistCapture) {
    const proposal = jobRecordProposalV1.parse(input.proposal);
    const { kind, acquisition } = storedSource(input);
    const bytes = Buffer.from(input.text, "utf8");
    const hash = createHash("sha256").update(bytes).digest("hex");
    validateProposalReferences(proposal, input.captureId, input.text);
    return withTenant(this.pool, context, async (db) => {
      let actor: string | undefined;
      if (input.practiceSessionDigest) {
        const auth = (await db.$client.query("SELECT * FROM app.authenticate_practice_session($1)", [input.practiceSessionDigest])).rows[0];
        if (!auth || auth.tenant_id !== context.tenantId) throw new PracticeAccessError("UNAUTHENTICATED");
        actor = auth.membership_id;
      }
      // Serialize the tenant/capture identity before looking for a prior result, including
      // the absent-row case. This business lock precedes all inserts and any audit work.
      await db.$client.query("SELECT pg_advisory_xact_lock(hashtext($1::uuid::text),hashtext('capture:' || $2::uuid::text))", [context.tenantId, input.captureId]);
      // Ignore only the retired raw field on legacy rows, inside SQL: never return its
      // value to the application or rewrite the row. All retained provenance still matches.
      const existing = (await db.$client.query(`SELECT p.*,s.content_text,s.kind AS source_kind,
        (s.acquisition_metadata - 'rawFinalText') IS NOT DISTINCT FROM $3::jsonb AS acquisition_matches,
        p.proposal = $4::jsonb AS proposal_matches
        FROM app.job_record_proposal p JOIN app.capture_source s ON (s.tenant_id,s.id)=(p.tenant_id,p.source_id)
        WHERE p.tenant_id=$1 AND p.capture_id=$2`, [context.tenantId,input.captureId,acquisition,proposal])).rows[0];
      if (existing) {
        if (input.practiceSessionDigest) {
          const owner = (await db.$client.query("SELECT 1 FROM app.job WHERE tenant_id=$1 AND id=$2 AND practice_session_digest=$3", [context.tenantId,existing.job_id,input.practiceSessionDigest])).rows[0];
          if (!owner) throw new PracticeAccessError("NOT_FOUND");
        }
        if (existing.source_sha256 !== hash || existing.content_text !== input.text ||
          existing.source_kind !== kind || !existing.acquisition_matches ||
          !existing.proposal_matches || existing.prompt_version !== input.promptVersion ||
          existing.schema_version !== input.schemaVersion || existing.model !== input.model) {
          throw new CaptureConflictError("A capture id cannot be reused for different source data");
        }
        return existing;
      }
      const jobId=randomUUID(), proposalId=randomUUID();
      await db.$client.query(`INSERT INTO app.capture_source(id,tenant_id,kind,content_bytes,content_text,sha256,acquisition_metadata,audio_byte_length) VALUES($1,$2,$3,$4,$5,$6,$7,0)`,[input.captureId,context.tenantId,kind,bytes,input.text,hash,acquisition]);
      await db.$client.query(`INSERT INTO app.job(id,tenant_id,title,practice_session_digest,practice_scenario) VALUES($1,$2,$3,$4,$5)`,[jobId,context.tenantId,proposal.title.value,input.practiceSessionDigest??null,input.practiceSessionDigest?"capture":null]);
      await db.$client.query(`INSERT INTO app.job_record_proposal(id,tenant_id,capture_id,job_id,source_id,source_version,source_sha256,prompt_version,schema_version,model,proposal) VALUES($1,$2,$3,$4,$3,1,$5,$6,$7,$8,$9)`,[proposalId,context.tenantId,input.captureId,jobId,hash,input.promptVersion,input.schemaVersion,input.model,proposal]);
      for (const [index,line] of proposal.lines.entries()) {
        const scopeId=randomUUID();
        await db.$client.query(`INSERT INTO app.scope_identity(id,tenant_id,job_id) VALUES($1,$2,$3)`,[scopeId,context.tenantId,jobId]);
        await db.$client.query(`INSERT INTO app.proposal_line(id,tenant_id,job_id,scope_item_id,source_hash,source_reference,proposal_id,ordinal,proposed_data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[randomUUID(),context.tenantId,jobId,scopeId,hash,`${input.captureId}:v1`,proposalId,index+1,line]);
      }
      if (process.env.JOBGUARD_LOCAL_V2 === "1" || input.sourceKind === "hosted_transcript") {
        await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1",
          actorRef: actor ? `membership:${actor}` : "system:capture", eventType: "v2_capture.created",
          subjectType: "job", subjectRef: jobId, payload: { references: { captureId: input.captureId, proposalId },
            hashes: { source: hash }, classifications: { action: "operational" } } }]);
      }
      return { id:proposalId, capture_id:input.captureId, job_id:jobId, source_id:input.captureId, source_version:1, source_sha256:hash, proposal, content_text:input.text };
    });
  }

  /** Dark fixture intake keeps the evidence's existing job. It stores a labelled
   * source only, never a second job, canonical scope, approval or commercial fact. */
  async persistSpeechFixtureSource(context: VerifiedTenantContext, captureId: string, raw: unknown) {
    if (process.env.JOBGUARD_ENV !== "synthetic_demo") throw new Error("SPEECH_FIXTURE_DARK_ONLY");
    const source = deepgramTranscriptSourceV1.parse(raw);
    // Fixture text is available in the immediate result only. Digests preserve strict retry identity.
    const { originalText, rawTranscript, ...facts } = source.acquisition;
    const a = { ...facts, originalSha256: createHash("sha256").update(originalText).digest("hex"),
      rawSha256: createHash("sha256").update(rawTranscript).digest("hex") };
    const hash = createHash("sha256").update(source.text).digest("hex");
    return withTenant(this.pool, context, async db => {
      const { database } = (await db.$client.query<{ database: string }>("SELECT current_database() AS database")).rows[0]!;
      if (database !== "jobguard_synthetic_demo") throw new Error("SPEECH_FIXTURE_DARK_ONLY");
      await db.$client.query("SELECT pg_advisory_xact_lock(hashtext($1::uuid::text),hashtext('capture:' || $2::uuid::text))", [context.tenantId,captureId]);
      const evidence = (await db.$client.query(`SELECT e.id FROM app.evidence_object e
        JOIN app.evidence_upload u ON (u.tenant_id,u.id)=(e.tenant_id,e.upload_id)
        WHERE e.tenant_id=$1 AND e.id=$2 AND e.job_id=$3 AND e.kind='original'
        AND e.evidence_type='synthetic_speech_audio' AND e.content_type='audio/wav'
        AND e.object_version_id=$4 AND e.sha256=$5 AND e.byte_length=$6
        AND u.state='verified' AND u.object_version_id=e.object_version_id`,
        [context.tenantId,a.evidenceId,a.evidenceJobId,a.objectVersionId,a.sourceSha256,a.audioByteLength])).rows[0];
      if (!evidence) throw new SpeechAudioError();
      const existing = (await db.$client.query(`SELECT kind,sha256,audio_byte_length,
        -- Compare pre-DK-02 rows in place without reading or sending the old raw fields.
        (acquisition_metadata = $3::jsonb OR (
          acquisition_metadata - 'originalText' - 'rawTranscript' = $4::jsonb
          AND encode(sha256(convert_to(acquisition_metadata->>'originalText','UTF8')),'hex') = $5
          AND encode(sha256(convert_to(acquisition_metadata->>'rawTranscript','UTF8')),'hex') = $6
        )) AS acquisition_matches
        FROM app.capture_source WHERE tenant_id=$1 AND id=$2`,[context.tenantId,captureId,a,facts,a.originalSha256,a.rawSha256])).rows[0];
      if (existing) {
        if (existing.kind !== source.kind || existing.sha256 !== hash || existing.audio_byte_length !== a.audioByteLength || !existing.acquisition_matches)
          throw new CaptureConflictError("A capture id cannot be reused for different source data");
      } else {
        await db.$client.query(`INSERT INTO app.capture_source
          (id,tenant_id,kind,content_bytes,content_text,sha256,acquisition_metadata,audio_byte_length)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[captureId,context.tenantId,source.kind,Buffer.alloc(0),"",hash,a,a.audioByteLength]);
        await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: "system:speech_fixture",
          eventType: "speech_fixture.created", subjectType: "job", subjectRef: a.evidenceJobId,
          payload: { references: { captureId, evidenceId: a.evidenceId }, hashes: { source: hash } } }]);
      }
      return { sourceId:captureId, jobId:a.evidenceJobId, source };
    });
  }

  async readByJob(context: VerifiedTenantContext, jobId: string) {
    return withTenant(this.pool, context, async (db) => {
      const proposal=(await db.$client.query(`SELECT p.id,p.job_id,p.capture_id,p.proposal,s.content_text,
        CASE WHEN s.kind='audio' AND s.acquisition_metadata->>'contractVersion'='hosted_transcript_v1'
          THEN 'hosted_transcript' ELSE s.kind END AS source_kind,(s.acquisition_metadata - 'rawFinalText') AS acquisition_metadata,s.audio_byte_length,p.source_version,j.status FROM app.job_record_proposal p JOIN app.capture_source s ON (s.tenant_id,s.id)=(p.tenant_id,p.source_id) JOIN app.job j ON (j.tenant_id,j.id)=(p.tenant_id,p.job_id) WHERE p.tenant_id=$1 AND p.job_id=$2`,[context.tenantId,jobId])).rows[0];
      if(!proposal) return null;
      const lines=(await db.$client.query(`SELECT id,scope_item_id,proposed_data,source_reference FROM app.proposal_line WHERE tenant_id=$1 AND job_id=$2 AND proposal_id=$3 ORDER BY ordinal`,[context.tenantId,jobId,proposal.id])).rows;
      return {...proposal,lines};
    });
  }
}

function validateProposalReferences(value: unknown, sourceId: string, source: string): void {
  if (!value || typeof value !== "object") return;
  const record=value as Record<string,unknown>;
  if (record.kind === "extracted") {
    const span=record.span as {sourceId:string;sourceVersion:number;start:number;end:number};
    if (span.sourceId!==sourceId || span.sourceVersion!==1 || span.start<0 || span.start>=span.end || span.end>source.length) throw new Error("INVALID_SOURCE_REFERENCE");
  }
  for (const child of Object.values(record)) Array.isArray(child) ? child.forEach((item)=>validateProposalReferences(item,sourceId,source)) : validateProposalReferences(child,sourceId,source);
}
