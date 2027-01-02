import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { assertReviewConfirmable, assertReviewLineage, calculateNetLine, money, parseQuantity, proposalReviewV1, ReviewConflictError, type ProposalReview } from "@jobguard/core";
import type { CommandMutation, ConsequentialCommand } from "./commands.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

export class ProposalReviewRepository {
  constructor(private readonly pool: Pool) {}

  async save(context: VerifiedTenantContext, raw: unknown, expectedRevision: number): Promise<ProposalReview> {
    const review=proposalReviewV1.parse(raw);
    // RT-FIX-24 repair 8 (P2): the same lineage rules as the review screen, on every save.
    assertReviewLineage(review);
    if(review.revision!==expectedRevision) throw new ReviewConflictError("The submitted review revision is stale");
    return withTenant(this.pool,context,async db=>{
      const current=(await db.$client.query<{revision:number;state:string}>(`SELECT revision,state FROM app.proposal_review WHERE tenant_id=$1 AND (id=$2 OR proposal_id=$3) AND job_id=$4 FOR UPDATE`,[context.tenantId,review.reviewId,review.proposalId,review.jobId])).rows[0];
      if(current && (current.revision!==expectedRevision || current.state!=="reviewing")) throw new ReviewConflictError("The review changed; reconcile before saving");
      const proposal=(await db.$client.query<{proposal:{questions:Array<{question:{value:string}}>}}>(`SELECT proposal FROM app.job_record_proposal WHERE tenant_id=$1 AND job_id=$2 AND id=$3`,[context.tenantId,review.jobId,review.proposalId])).rows[0];
      if(!proposal) throw new ReviewConflictError("Proposal is unavailable");
      const originalQuestions=proposal.proposal.questions.map(item=>item.question.value).sort();
      const reviewedQuestions=review.questions.map(item=>item.question).sort();
      if(JSON.stringify(originalQuestions)!==JSON.stringify(reviewedQuestions)) throw new ReviewConflictError("Every flagged question must remain in the review");
      await assertCapturedIdentitiesReconciled(db,context.tenantId,review);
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
      for(const q of review.questions) await db.$client.query(`INSERT INTO app.proposal_review_question(id,tenant_id,job_id,review_id,question,blocking,disposition,answer,confirmed_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[q.id,context.tenantId,review.jobId,review.reviewId,q.question,q.blocking,q.disposition,q.answer,q.confirmedBy??null]);
      const next=expectedRevision+1;
      await db.$client.query(`UPDATE app.proposal_review SET revision=$3,updated_at=transaction_timestamp() WHERE tenant_id=$1 AND id=$2`,[context.tenantId,review.reviewId,next]);
      return {...review,revision:next};
    });
  }

  async read(context:VerifiedTenantContext,jobId:string):Promise<ProposalReview|null>{return withTenant(this.pool,context,async db=>{const head=(await db.$client.query<{id:string;proposal_id:string;revision:number}>(`SELECT id,proposal_id,revision FROM app.proposal_review WHERE tenant_id=$1 AND job_id=$2`,[context.tenantId,jobId])).rows[0];if(!head)return null;const lines=(await db.$client.query<any>(`SELECT l.*,coalesce(array_agg(p.parent_scope_item_id) FILTER(WHERE p.parent_scope_item_id IS NOT NULL),'{}') parents FROM app.proposal_review_line l LEFT JOIN app.proposal_review_line_parent p ON (p.tenant_id,p.review_id,p.line_id)=(l.tenant_id,l.review_id,l.id) WHERE l.tenant_id=$1 AND l.review_id=$2 GROUP BY l.tenant_id,l.id ORDER BY l.ordinal`,[context.tenantId,head.id])).rows;const questions=(await db.$client.query<any>(`SELECT * FROM app.proposal_review_question WHERE tenant_id=$1 AND review_id=$2 ORDER BY id`,[context.tenantId,head.id])).rows;return proposalReviewV1.parse({version:"proposal_review_v1",reviewId:head.id,proposalId:head.proposal_id,jobId,revision:head.revision,lines:lines.map(x=>({id:x.id,scopeItemId:x.scope_item_id,origin:x.origin,description:x.description,room:x.room,category:x.category,quantity:x.quantity_decimal,unit:x.unit,unitPricePence:x.unit_price_pence===null?null:Number(x.unit_price_pence),disposition:x.disposition,dismissalReason:x.dismissal_reason,parentScopeItemIds:x.parents,sourceExcerpt:x.source_excerpt,...(x.price_basis?{priceBasis:x.price_basis}:{})})),questions:questions.map(x=>({id:x.id,question:x.question,blocking:x.blocking,disposition:x.disposition,answer:x.answer,...(x.confirmed_by?{confirmedBy:x.confirmed_by}:{})}))});});}
}

/** The immutable proposal owns the original line/identity pairs, including retired parents. */
async function assertCapturedIdentitiesReconciled(db:TenantTransaction,tenantId:string,review:ProposalReview){
  const original=(await db.$client.query<{id:string;scope_item_id:string}>(`SELECT id,scope_item_id FROM app.proposal_line WHERE tenant_id=$1 AND job_id=$2 AND proposal_id=$3`,[tenantId,review.jobId,review.proposalId])).rows;
  const proposed=review.lines.filter(line=>line.origin==="proposal");
  const identities=new Set(review.lines.map(line=>line.scopeItemId));
  if(identities.size!==review.lines.length || proposed.length!==original.length || original.some(line=>!proposed.some(candidate=>candidate.id===line.id&&candidate.scopeItemId===line.scope_item_id))){
    throw new ReviewConflictError("Every captured identity must remain in the review with its original line");
  }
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
    }
    // QD-05 (#1132 review #10): every derived row's edges are kept, including a combined row that was later split (or
    // combined again), so an accepted part still traces through it to the rows the customer first described.
    for(const line of this.review.lines.filter(x=>x.disposition==="accepted"||x.disposition==="split"||x.disposition==="merged"))
      for(const parent of line.parentScopeItemIds) await db.$client.query(`INSERT INTO app.scope_lineage(tenant_id,job_id,parent_scope_item_id,child_scope_item_id,kind) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[tenantId,this.review.jobId,parent,line.scopeItemId,lineageKind(this.review.lines.find(other=>other.scopeItemId===parent)?.disposition,line.parentScopeItemIds.length)]);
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
// CW-02 LATER (b): the same for a question's confirmedBy button mark (2380), which 0521 doesn't rebuild either.
export function confirmedReviewContent(review:ProposalReview){return JSON.stringify({...review,lines:review.lines.map(({priceBasis:_,...line})=>line),questions:review.questions.map(({confirmedBy:_,...question})=>question)});}
export function reviewContentHash(review:ProposalReview){return createHash("sha256").update(confirmedReviewContent(review)).digest("hex");}

/** RT-FIX-24 repair 5 (P1-3): the edge kind is the parent's own recorded operation (a one-row room price is a merge into
 * one row, a split part is a split); only a parent the review doesn't hold falls back to the parent count. */
export function lineageKind(parentDisposition: string | undefined, parents: number): "merge" | "split" {
  if (parentDisposition === "merged") return "merge";
  if (parentDisposition === "split") return "split";
  return parents > 1 ? "merge" : "split";
}
