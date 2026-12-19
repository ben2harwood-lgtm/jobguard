import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { OpenFactError } from "./v2-open-fact-repository.js";
import { reviewAnswer } from "./review-repository.js";
import { reviewAnswers, spokenQuestionAt, spokenSpan, type spokenQuestionSourceV1, type SpokenSpan } from "./v2-spoken-question.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const questionIndex = z.number().int().min(0).max(199);

export const spokenQuestionCommandV1 = z.strictObject({
  version: z.literal("v2-spoken-question-command.v1"),
  action: z.literal("dismiss"),
  commandId: uuid,
  proposalId: uuid,
  questionIndex,
});

export type SpokenQuestionCommand = z.input<typeof spokenQuestionCommandV1>;

/** One question from the job's reviewed spoken quote that is not yet an open fact or set aside. */
export type SpokenQuestionOffer = {
  proposalId: string;
  captureId: string;
  questionIndex: number;
  question: string;
  // What the builder wrote against it while reviewing the quote, if anything.
  reviewAnswer: string | null;
  // The builder's own words this question points at, when they can be found exactly.
  said: (SpokenSpan & { text: string }) | null;
};

export type SpokenQuestionDismissal = {
  proposalId: string; questionIndex: number; commandId: string; actorMembershipId: string; recordedAt: Date;
};

type ProposalRow = {
  proposalId: string; captureId: string; sourceId: string; sourceText: string; questions: unknown;
};

const lockKey = (tenantId: string, jobId: string, proposalId: string, index: number) =>
  `${tenantId}:spoken_question:${jobId}:${proposalId}:${index}`;

// The proposals on this job whose review the builder has confirmed, with what was said.
async function confirmedProposals(client: PoolClient, tenantId: string, jobId: string, proposalId: string | null) {
  const { rows } = await client.query<ProposalRow>(`
    SELECT p.id AS "proposalId", p.capture_id AS "captureId", p.source_id AS "sourceId", s.content_text AS "sourceText",
      p.proposal->'questions' AS questions
    FROM app.job j
    JOIN app.job_record_proposal p ON (p.tenant_id, p.job_id) = (j.tenant_id, j.id)
    JOIN app.proposal_review r ON (r.tenant_id, r.job_id, r.proposal_id) = (p.tenant_id, p.job_id, p.id) AND r.state = 'confirmed'
    JOIN app.capture_source s ON (s.tenant_id, s.id, s.source_version) = (p.tenant_id, p.source_id, p.source_version)
    WHERE (j.tenant_id, j.id) = ($1, $2) AND ($3::uuid IS NULL OR p.id = $3)
    ORDER BY p.created_at, p.id
  `, [tenantId, jobId, proposalId]);
  return rows;
}

/**
 * Checks a spoken question named by an open-fact log command, under that question's lock, and returns
 * where its words are. The caller (OpenFactRepository.log) holds the transaction and inserts the fact.
 */
export async function spokenSourceIn(client: PoolClient, tenantId: string, jobId: string, commandId: string,
  source: z.output<typeof spokenQuestionSourceV1>) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2212))",
    [lockKey(tenantId, jobId, source.proposalId, source.questionIndex)]);
  const [proposal] = await confirmedProposals(client, tenantId, jobId, source.proposalId);
  const stored = proposal ? spokenQuestionAt(proposal.questions, source.questionIndex) : null;
  if (!proposal || !stored) throw new OpenFactError("OPEN_FACT_REFERENCE_INVALID");
  const { rowCount: dismissed } = await client.query(`
    SELECT FROM app.v2_spoken_question_dismissal WHERE (tenant_id, job_id, proposal_id, question_index) = ($1, $2, $3, $4)
  `, [tenantId, jobId, source.proposalId, source.questionIndex]);
  if (dismissed) throw new OpenFactError("OPEN_FACT_OFFER_CLOSED");
  // An exact retry of the same log command finds its own fact here and replays; any other command is too late.
  const { rows: [existing] } = await client.query<{ id: string }>(`
    SELECT id FROM app.v2_open_fact WHERE (tenant_id, job_id, source_proposal_id, source_question_index) = ($1, $2, $3, $4)
  `, [tenantId, jobId, source.proposalId, source.questionIndex]);
  if (existing && existing.id !== commandId) throw new OpenFactError("OPEN_FACT_OFFER_CLOSED");
  return spokenSpan(stored, proposal.sourceId, proposal.sourceText);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

export class SpokenQuestionRepository {
  constructor(private readonly pool: Pool) {}

  offers(context: VerifiedTenantContext, jobId: string): Promise<SpokenQuestionOffer[]> {
    return withTenant(this.pool, context, async ({ $client }) => {
      const proposals = await confirmedProposals($client, context.tenantId, jobId, null);
      if (!proposals.length) return [];
      const { rows: taken } = await $client.query<{ proposalId: string; questionIndex: number }>(`
        SELECT source_proposal_id AS "proposalId", source_question_index AS "questionIndex" FROM app.v2_open_fact
        WHERE (tenant_id, job_id) = ($1, $2) AND source_proposal_id IS NOT NULL
        UNION ALL
        SELECT proposal_id, question_index FROM app.v2_spoken_question_dismissal WHERE (tenant_id, job_id) = ($1, $2)
      `, [context.tenantId, jobId]);
      const closed = new Set(taken.map(row => `${row.proposalId}:${row.questionIndex}`));
      const { rows: reviewed } = await $client.query<{ id: string; proposalId: string; question: string; answer: string | null }>(`
        SELECT q.id, r.proposal_id AS "proposalId", q.question, q.answer
        FROM app.proposal_review r
        JOIN app.proposal_review_question q ON (q.tenant_id, q.job_id, q.review_id) = (r.tenant_id, r.job_id, r.id)
        LEFT JOIN app.proposal_line l ON (l.tenant_id,l.job_id,l.proposal_id,l.scope_item_id) = (r.tenant_id,r.job_id,r.proposal_id,q.id)
        WHERE (r.tenant_id, r.job_id) = ($1, $2) AND r.state = 'confirmed'
        ORDER BY l.ordinal, q.id
      `, [context.tenantId, jobId]);
      const offers: SpokenQuestionOffer[] = [];
      for (const proposal of proposals) {
        const questions = Array.isArray(proposal.questions) ? proposal.questions : [];
        const texts = questions.map((_, index) => spokenQuestionAt(questions, index)?.question?.value as string | undefined ?? "");
        const answers = reviewAnswers(texts, reviewed.filter(row => row.proposalId === proposal.proposalId)
          .map(row => ({ question: row.question, answer: reviewAnswer(row) })));
        questions.forEach((_, index) => {
          const stored = spokenQuestionAt(questions, index);
          // A question past the 200 a command can name (pre-review P3) is never offered, so no row is stuck on screen.
          if (!stored || index > 199 || closed.has(`${proposal.proposalId}:${index}`)) return;
          const span = spokenSpan(stored, proposal.sourceId, proposal.sourceText);
          offers.push({ proposalId: proposal.proposalId, captureId: proposal.captureId, questionIndex: index,
            question: texts[index]!, reviewAnswer: answers[index] ?? null,
            said: span && { ...span, text: proposal.sourceText.slice(span.start, span.end) } });
        });
      }
      return offers;
    });
  }

  dismiss(context: VerifiedTenantContext, jobId: string, sessionId: string, input: SpokenQuestionCommand) {
    const parsed = spokenQuestionCommandV1.safeParse(input);
    if (!parsed.success) throw new OpenFactError("OPEN_FACT_INVALID_COMMAND");
    const command = parsed.data;
    const digest = createHash("sha256").update(JSON.stringify(canonical({ jobId, command }))).digest("hex");
    return withTenant(this.pool, context, async database => {
      const { $client } = database;
      const credential = createHash("sha256").update(sessionId).digest("hex");
      const { rows: [actor] } = await $client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [credential]);
      if (!actor?.id) throw new OpenFactError("OPEN_FACT_EDITOR_REQUIRED");
      const prior = await this.replay($client, context.tenantId, command.commandId, actor.id, digest);
      if (prior) return prior;
      await $client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2212))",
        [lockKey(context.tenantId, jobId, command.proposalId, command.questionIndex)]);
      // An exact retry that committed while this one waited for the lock.
      const raced = await this.replay($client, context.tenantId, command.commandId, actor.id, digest);
      if (raced) return raced;
      const [proposal] = await confirmedProposals($client, context.tenantId, jobId, command.proposalId);
      if (!proposal || !spokenQuestionAt(proposal.questions, command.questionIndex)) {
        throw new OpenFactError("OPEN_FACT_REFERENCE_INVALID");
      }
      const { rowCount: logged } = await $client.query(`
        SELECT FROM app.v2_open_fact WHERE (tenant_id, job_id, source_proposal_id, source_question_index) = ($1, $2, $3, $4)
      `, [context.tenantId, jobId, command.proposalId, command.questionIndex]);
      if (logged) throw new OpenFactError("OPEN_FACT_OFFER_CLOSED");
      const { rows: [saved] } = await $client.query<SpokenQuestionDismissal>(`
        INSERT INTO app.v2_spoken_question_dismissal (tenant_id, job_id, proposal_id, question_index, command_id,
          request_digest, actor_membership_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT DO NOTHING
        RETURNING proposal_id AS "proposalId", question_index AS "questionIndex", command_id AS "commandId",
          actor_membership_id AS "actorMembershipId", recorded_at AS "recordedAt"
      `, [context.tenantId, jobId, command.proposalId, command.questionIndex, command.commandId, digest, actor.id]);
      // Already set aside by another command (the command id itself is checked by replay above).
      if (!saved) throw new OpenFactError("OPEN_FACT_OFFER_CLOSED");
      await this.audit(database, jobId, saved, digest);
      return saved;
    });
  }

  // References only: no question text or spoken words enter the chain.
  private audit(database: TenantTransaction, jobId: string, saved: SpokenQuestionDismissal, digest: string) {
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${saved.actorMembershipId}`,
      eventType: "v2_spoken_question.dismiss", subjectType: "job", subjectRef: jobId,
      payload: { references: { commandId: saved.commandId, proposalId: saved.proposalId, questionIndex: String(saved.questionIndex) },
        hashes: { request: digest }, classifications: { action: "operational" } } }]);
  }

  private async replay(client: PoolClient, tenantId: string, commandId: string, actorId: string, digest: string) {
    const { rows: [prior] } = await client.query<SpokenQuestionDismissal & { requestDigest: string }>(`
      SELECT proposal_id AS "proposalId", question_index AS "questionIndex", command_id AS "commandId",
        actor_membership_id AS "actorMembershipId", recorded_at AS "recordedAt", request_digest AS "requestDigest"
      FROM app.v2_spoken_question_dismissal WHERE (tenant_id, command_id) = ($1, $2)
    `, [tenantId, commandId]);
    if (!prior) return null;
    if (prior.requestDigest !== digest || prior.actorMembershipId !== actorId) throw new OpenFactError("OPEN_FACT_COMMAND_CONFLICT");
    const { requestDigest: _, ...saved } = prior;
    return saved;
  }
}
