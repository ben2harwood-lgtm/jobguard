import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { bareAmountAsk, bareAmountConfirmation, assertReviewConfirmable, assertReviewLineage, calculateNetLine, money, parseQuantity, proposalReviewV1, ReviewConflictError, type ProposalReview } from "@jobguard/core";
import type { CommandMutation, ConsequentialCommand } from "./commands.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { appendAuditBatch } from "./audit.js";

type Question = ProposalReview["questions"][number];

// The v1 question table has a single answer cell. Store a button action separately from
// free text using an id-bound tag. The public review always carries a boolean and a readable answer.
const buttonTag = (id: string) => JSON.stringify({ confirmedBareAmount: id.toLowerCase() });
function storedQuestion({ scopeItemId: _, bareAmountConfirmed, ...q }: Question) {
  if (bareAmountConfirmed) return { ...q, answer: buttonTag(q.id) };
  if (q.answer === buttonTag(q.id) && bareAmountAsk(q.question)) throw new ReviewConflictError("Reserved confirmation value");
  return q;
}

export function reviewAnswer(q: Pick<Question, "id" | "question" | "answer">) {
  const ask = bareAmountAsk(q.question);
  return ask && q.answer === buttonTag(q.id) ? bareAmountConfirmation(ask.pence) : q.answer;
}

function readQuestion(q: Question, scopes: Set<string>): Question {
  const ask = bareAmountAsk(q.question);
  if (!ask) return q;
  const confirmed = q.answer === buttonTag(q.id);
  return { ...q, ...(scopes.has(q.id) ? { scopeItemId: q.id } : {}), bareAmountConfirmed: confirmed,
    answer: reviewAnswer(q) };
}

export class ProposalReviewRepository {
  constructor(private readonly pool: Pool) {}

  async save(context: VerifiedTenantContext, raw: unknown, expectedRevision: number): Promise<ProposalReview> {
    const review=proposalReviewV1.parse(raw);
    // RT-FIX-24 repair 8 (P2): the same lineage rules as the review screen, on every save.
    assertReviewLineage(review);
    if(review.revision!==expectedRevision) throw new ReviewConflictError("The submitted review revision is stale");
    return withTenant(this.pool,context,async db=>{
      const current=(await db.$client.query<{revision:number;state:string}>(`SELECT revision,state FROM app.proposal_review WHERE tenant_id=$1 AND (id=$2 OR proposal_id=$3) AND job_id=$4 FOR UPDATE`,[context.tenantId,review.reviewId,review.proposalId,review.jobId])).rows[0];
      const bare = review.questions.some(q => bareAmountAsk(q.question));
      const digest = bare ? createHash("sha256").update(JSON.stringify(review)).digest("hex") : null;
      // This draft command's replay key is the review and expected revision. A different edit must reconcile.
      if (digest && current?.revision === expectedRevision + 1 && current.state === "reviewing") {
        const replay = await db.$client.query(`SELECT 1 FROM app.audit_event WHERE tenant_id=$1 AND subject_type='job'
          AND subject_ref=$2 AND event_type='v2_capture.review_saved' AND payload->'hashes'->>'draft'=$3`,
          [context.tenantId, review.jobId, digest]);
        if (replay.rowCount) return { ...review, revision: current.revision };
      }
      if(current && (current.revision!==expectedRevision || current.state!=="reviewing")) throw new ReviewConflictError("The review changed; reconcile before saving");
      const proposal=(await db.$client.query<{proposal:{questions:Array<{question:{value:string};lineIndex?:number}>}}>(`SELECT proposal FROM app.job_record_proposal WHERE tenant_id=$1 AND job_id=$2 AND id=$3`,[context.tenantId,review.jobId,review.proposalId])).rows[0];
      if(!proposal) throw new ReviewConflictError("Proposal is unavailable");
      const originals = await assertCapturedIdentitiesReconciled(db,context.tenantId,review);
      // A reader asks at most once per bare row. Its review question uses that row's immutable scope id
      // as its key, so even two identical questions survive arbitrary review ordering.
      const originalQuestions = proposal.proposal.questions.map(item => {
        const scope = item.lineIndex === undefined ? undefined : originals[item.lineIndex]?.scope_item_id;
        if (item.lineIndex !== undefined && !scope) throw new ReviewConflictError("Missing question row");
        return JSON.stringify([item.question.value, scope]);
      }).sort();
      const scopes = new Set(originals.map(row => row.scope_item_id));
      const reviewedQuestions = review.questions.map(q => {
        if (q.scopeItemId ? q.id !== q.scopeItemId : scopes.has(q.id.toLowerCase()))
          throw new ReviewConflictError("The question belongs to another row");
        return JSON.stringify([q.question, q.scopeItemId]);
      }).sort();
      if(JSON.stringify(originalQuestions)!==JSON.stringify(reviewedQuestions)) throw new ReviewConflictError("Every flagged question must remain in the review");
      if(!current){
        if(expectedRevision!==0) throw new ReviewConflictError("The review does not have the expected revision");
        await db.$client.query(`INSERT INTO app.proposal_review(id,tenant_id,job_id,proposal_id,revision) VALUES($1,$2,$3,$4,0)`,[review.reviewId,context.tenantId,review.jobId,review.proposalId]);
      } else {
        await db.$client.query(`DELETE FROM app.proposal_review_question WHERE tenant_id=$1 AND review_id=$2`,[context.tenantId,review.reviewId]);
        await db.$client.query(`DELETE FROM app.proposal_review_line_parent WHERE tenant_id=$1 AND review_id=$2`,[context.tenantId,review.reviewId]);
        await db.$client.query(`DELETE FROM app.proposal_review_line WHERE tenant_id=$1 AND review_id=$2`,[context.tenantId,review.reviewId]);
      }
      for(const [ordinal,line] of review.lines.entries()){
        await ensureScopeIdentity(db,context.tenantId,review.jobId,line.scopeItemId);
        await db.$client.query(`INSERT INTO app.proposal_review_line(id,tenant_id,review_id,job_id,scope_item_id,origin,description,room,category,quantity_decimal,unit,unit_price_pence,disposition,dismissal_reason,source_excerpt,ordinal,price_basis) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,[line.id,context.tenantId,review.reviewId,review.jobId,line.scopeItemId,line.origin,line.description,line.room,line.category,line.quantity,line.unit,line.unitPricePence,line.disposition,line.dismissalReason,line.sourceExcerpt,ordinal+1,line.priceBasis??null]);
        for(const parent of line.parentScopeItemIds) await db.$client.query(`INSERT INTO app.proposal_review_line_parent(tenant_id,job_id,review_id,line_id,parent_scope_item_id) VALUES($1,$2,$3,$4,$5)`,[context.tenantId,review.jobId,review.reviewId,line.id,parent]);
      }
      for(const q of review.questions.map(storedQuestion)) await db.$client.query(`INSERT INTO app.proposal_review_question(id,tenant_id,job_id,review_id,question,blocking,disposition,answer) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[q.id,context.tenantId,review.jobId,review.reviewId,q.question,q.blocking,q.disposition,q.answer]);
      const next=expectedRevision+1;
      await db.$client.query(`UPDATE app.proposal_review SET revision=$3,updated_at=transaction_timestamp() WHERE tenant_id=$1 AND id=$2`,[context.tenantId,review.reviewId,next]);
      if (digest) {
        const { actor } = (await db.$client.query("SELECT app.current_actor() actor")).rows[0]!;
        await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
          eventType: "v2_capture.review_saved", subjectType: "job", subjectRef: review.jobId,
          payload: { references: { reviewId: review.reviewId, revision: String(next) }, hashes: { draft: digest } } }]);
      }
      return {...review,revision:next};
    });
  }

  async read(context:VerifiedTenantContext,jobId:string):Promise<ProposalReview|null>{return withTenant(this.pool,context,async db=>{const head=(await db.$client.query<{id:string;proposal_id:string;revision:number}>(`SELECT id,proposal_id,revision FROM app.proposal_review WHERE tenant_id=$1 AND job_id=$2`,[context.tenantId,jobId])).rows[0];if(!head)return null;const lines=(await db.$client.query<any>(`SELECT l.*,coalesce(array_agg(p.parent_scope_item_id) FILTER(WHERE p.parent_scope_item_id IS NOT NULL),'{}') parents FROM app.proposal_review_line l LEFT JOIN app.proposal_review_line_parent p ON (p.tenant_id,p.review_id,p.line_id)=(l.tenant_id,l.review_id,l.id) WHERE l.tenant_id=$1 AND l.review_id=$2 GROUP BY l.tenant_id,l.id ORDER BY l.ordinal`,[context.tenantId,head.id])).rows;const questions=(await db.$client.query<any>(`SELECT * FROM app.proposal_review_question WHERE tenant_id=$1 AND review_id=$2 ORDER BY id`,[context.tenantId,head.id])).rows;const scopes=new Set<string>(lines.filter(x=>x.origin==="proposal").map(x=>x.scope_item_id));return proposalReviewV1.parse({version:"proposal_review_v1",reviewId:head.id,proposalId:head.proposal_id,jobId,revision:head.revision,lines:lines.map(x=>({id:x.id,scopeItemId:x.scope_item_id,origin:x.origin,description:x.description,room:x.room,category:x.category,quantity:x.quantity_decimal,unit:x.unit,unitPricePence:x.unit_price_pence===null?null:Number(x.unit_price_pence),disposition:x.disposition,dismissalReason:x.dismissal_reason,parentScopeItemIds:x.parents,sourceExcerpt:x.source_excerpt,...(x.price_basis?{priceBasis:x.price_basis}:{})})),questions:questions.map(x=>readQuestion({id:x.id,question:x.question,blocking:x.blocking,disposition:x.disposition,answer:x.answer},scopes))});});}
}

/** The immutable proposal owns the original line/identity pairs, including retired parents. */
async function assertCapturedIdentitiesReconciled(db:TenantTransaction,tenantId:string,review:ProposalReview){
  const original=(await db.$client.query<{id:string;scope_item_id:string}>(`SELECT id,scope_item_id FROM app.proposal_line WHERE tenant_id=$1 AND job_id=$2 AND proposal_id=$3 ORDER BY ordinal`,[tenantId,review.jobId,review.proposalId])).rows;
  const proposed=review.lines.filter(line=>line.origin==="proposal");
  const identities=new Set(review.lines.map(line=>line.scopeItemId));
  if(identities.size!==review.lines.length || proposed.length!==original.length || original.some(line=>!proposed.some(candidate=>candidate.id===line.id&&candidate.scopeItemId===line.scope_item_id))){
    throw new ReviewConflictError("Every captured identity must remain in the review with its original line");
  }
  return original;
}

async function ensureScopeIdentity(db:TenantTransaction,tenantId:string,jobId:string,scopeId:string){
  await db.$client.query(`INSERT INTO app.scope_identity(id,tenant_id,job_id) VALUES($1,$2,$3) ON CONFLICT (tenant_id,id) DO NOTHING`,[scopeId,tenantId,jobId]);
  const valid=(await db.$client.query(`SELECT 1 FROM app.scope_identity WHERE tenant_id=$1 AND job_id=$2 AND id=$3`,[tenantId,jobId,scopeId])).rowCount;
  if(!valid) throw new ReviewConflictError("Scope identity belongs to another job");
}

export class ConfirmProposalReview implements CommandMutation<{jobId:string;reviewId:string;jobRevision:number;status:"quoting"}> {
  constructor(private readonly review:ProposalReview, private readonly failAfterScope=false){assertReviewConfirmable(review);}
  // M4-1-S-FLAKE: take the job's recovery command key (RecoveryCaseRepository's open lock) before any row lock. Otherwise
  // opening a case (key, then the tenant's recovery-message source lock, then the job row) and this command (job row
  // FOR UPDATE, then that source lock through the job update trigger) wait on each other and PostgreSQL cancels one.
  async lock(db:TenantTransaction){
    await db.$client.query("SELECT pg_advisory_xact_lock(hashtext(current_setting('app.tenant_id')),hashtext($1))",[this.review.jobId.toLowerCase()]);
  }
  async mutate(db:TenantTransaction,command:ConsequentialCommand){
    const tenantId=(await db.$client.query<{tenant:string}>(`SELECT current_setting('app.tenant_id') tenant`)).rows[0]!.tenant;
    const locked=(await db.$client.query<{revision:number;state:string}>(`SELECT revision,state FROM app.proposal_review WHERE tenant_id=$1 AND id=$2 AND job_id=$3 FOR UPDATE`,[tenantId,this.review.reviewId,this.review.jobId])).rows[0];
    if(!locked || locked.revision!==this.review.revision || locked.state!=="reviewing" || command.action.aggregateRevision!==this.review.revision) throw new ReviewConflictError("The review changed; reconcile before confirming");
    const job=(await db.$client.query<{revision:number;status:string}>(`SELECT revision,status FROM app.job WHERE tenant_id=$1 AND id=$2`,[tenantId,this.review.jobId])).rows[0];
    if(!job || job.status!=="draft") throw new ReviewConflictError("Job is no longer awaiting review");
    await assertCapturedIdentitiesReconciled(db,tenantId,this.review);
    for(const line of this.review.lines.filter(x=>x.disposition==="accepted")){
      await db.$client.query(`UPDATE app.scope_identity SET state='confirmed' WHERE tenant_id=$1 AND job_id=$2 AND id=$3`,[tenantId,this.review.jobId,line.scopeItemId]);
      const total=line.unitPricePence===null?null:calculateNetLine(parseQuantity(line.quantity!),money(line.unitPricePence)).pence;
      await db.$client.query(`INSERT INTO app.scope_revision(id,tenant_id,job_id,scope_item_id,revision,description,quantity_decimal,unit,unit_price_pence,total_pence) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8,$9)`,[randomUUID(),tenantId,this.review.jobId,line.scopeItemId,line.description,line.quantity,line.unit,line.unitPricePence,total]);
      await db.$client.query(`INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id) VALUES($1,$2,$3)`,[tenantId,this.review.jobId,line.scopeItemId]);
      for(const parent of line.parentScopeItemIds) await db.$client.query(`INSERT INTO app.scope_lineage(tenant_id,job_id,parent_scope_item_id,child_scope_item_id,kind) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[tenantId,this.review.jobId,parent,line.scopeItemId,lineageKind(this.review.lines.find(other=>other.scopeItemId===parent)?.disposition,line.parentScopeItemIds.length)]);
    }
    for(const line of this.review.lines.filter(x=>x.disposition==="dismissed"||x.disposition==="split"||x.disposition==="merged")) await db.$client.query(`UPDATE app.scope_identity SET state='retired' WHERE tenant_id=$1 AND job_id=$2 AND id=$3`,[tenantId,this.review.jobId,line.scopeItemId]);
    if(this.failAfterScope) throw new Error("SYNTHETIC_CONFIRMATION_FAILURE");
    const transitioned=(await db.$client.query<{revision:number}>(`SELECT revision FROM app.start_quote_from_review($1,$2,$3,$4,$5,$6,$7,$8)`,[tenantId,this.review.jobId,job.revision,command.actorMembershipId,command.commandId,command.authorizationId,this.review.reviewId,confirmedReviewContent(this.review)])).rows[0]!;
    return {jobId:this.review.jobId,reviewId:this.review.reviewId,jobRevision:transitioned.revision,status:"quoting" as const};
  }
}

export class DiscardDraftJob implements CommandMutation<{ jobId: string; revision: number; status: "lost" }> {
  constructor(private readonly tenantId: string) {}

  async mutate(db: TenantTransaction, command: ConsequentialCommand) {
    const result = await db.$client.query<{ jobId: string; revision: number; status: "lost" }>(
      `SELECT id AS "jobId",revision,status FROM app.discard_draft_job($1,$2,$3,$4,$5,$6)`,
      [this.tenantId, command.subjectRef, command.action.aggregateRevision, command.actorMembershipId, command.commandId, command.authorizationId],
    );
    return result.rows[0]!;
  }
}

// #1165 e2e (V2-SQ-N): app.start_quote_from_review (0521) rebuilds the saved review without price_basis and refuses
// any difference, so a room priced as one could never be confirmed. The confirmed content and its hash leave the
// marker out; the review revision, checked on both sides, still refuses any save made after the authorisation.
export function confirmedReviewContent(review:ProposalReview){return JSON.stringify({...review,lines:review.lines.map(({priceBasis:_,...line})=>line),questions:review.questions.map(storedQuestion)});}
export function reviewContentHash(review:ProposalReview){return createHash("sha256").update(confirmedReviewContent(review)).digest("hex");}

/** RT-FIX-24 repair 5 (P1-3): the edge kind is the parent's own recorded operation (a one-row room price is a merge into
 * one row, a split part is a split); only a parent the review doesn't hold falls back to the parent count. */
export function lineageKind(parentDisposition: string | undefined, parents: number): "merge" | "split" {
  if (parentDisposition === "merged") return "merge";
  if (parentDisposition === "split") return "split";
  return parents > 1 ? "merge" : "split";
}
