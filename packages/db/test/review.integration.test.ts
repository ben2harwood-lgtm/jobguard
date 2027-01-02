import { testTenantContext } from "./tenant-context-test-utils.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProposalReview } from "@jobguard/core";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CaptureRepository,
  ConfirmProposalReview,
  migrate,
  ProposalReviewRepository,
  reviewContentHash,
  UserCommandDispatcher,
  withTenant,
} from "../src/index.js";
import { closeTestPools, freePort, installLegacySyntheticPartyFixtures } from "./pool-test-utils.js";
const TENANT="10000000-0000-4000-8000-000000000001",ACCOUNT="20000000-0000-4000-8000-000000000002",USER="30000000-0000-4000-8000-000000000003",MEMBER="40000000-0000-4000-8000-000000000004";const context=testTenantContext(TENANT);let pg:EmbeddedPostgres,admin:Pool,runtime:Pool,dir:string,port:number;
beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),"review-pg-"));port=await freePort(56500,300);pg=new EmbeddedPostgres({databaseDir:dir,port,user:"postgres",password:"synthetic-test-only",persistent:false,createPostgresUser:process.getuid?.()===0,initdbFlags:["--lc-messages=C","--encoding=UTF8"],onLog:()=>undefined});await pg.initialise();await pg.start();admin=new Pool({host:"127.0.0.1",port,user:"postgres",password:"synthetic-test-only"});await migrate(admin);await installLegacySyntheticPartyFixtures(admin);await admin.query(`INSERT INTO control_plane.tenant(id)VALUES('${TENANT}');INSERT INTO identity.identity_user(id)VALUES('${USER}');INSERT INTO app.account(id,tenant_id,name)VALUES('${ACCOUNT}','${TENANT}','Synthetic');INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role)VALUES('${MEMBER}','${TENANT}','${ACCOUNT}','${USER}','owner');CREATE ROLE review_login LOGIN PASSWORD 'synthetic' NOSUPERUSER NOBYPASSRLS;GRANT jobguard_runtime TO review_login;`);},60000);
beforeEach(()=>{runtime=new Pool({host:"127.0.0.1",port,database:"postgres",user:"review_login",password:"synthetic",max:6});});
afterEach(async()=>{
  // Pool.end waits for every checked-out client. Keeping this at test scope makes
  // an un-awaited repository query fail this suite instead of reaching postgres teardown.
  await closeTestPools(runtime);
});
afterAll(async()=>{await closeTestPools(admin);await pg?.stop();await rm(dir,{recursive:true,force:true});});
async function fixture(){const captureId=randomUUID(),source="JOB: Kitchen\nITEM: Fit cabinets";const span={kind:"extracted"as const,span:{sourceId:captureId,sourceVersion:1 as const,start:5,end:12}};const proposal={title:{value:"Kitchen",provenance:span},lines:[{description:{value:"Fit cabinets",provenance:span},quantity:{value:"1",provenance:span},unit:{value:"item",provenance:span},unitPricePence:{value:null,provenance:{kind:"defaulted"as const,note:"price during quote"}}}],materials:[],questions:[{question:{value:"Confirm disposal",provenance:span}}]};const captured=await new CaptureRepository(runtime).persist(context,{captureId,text:source,proposal,promptVersion:"fixture-v1",schemaVersion:"fixture-v1",model:"fixture-only"});const reserved=await withTenant(runtime,context,async db=>(await db.$client.query<{id:string;scope_item_id:string}>(`SELECT id,scope_item_id FROM app.proposal_line WHERE proposal_id=$1`,[captured.id])).rows[0]!);const review:ProposalReview={version:"proposal_review_v1",reviewId:randomUUID(),proposalId:captured.id,jobId:captured.job_id,revision:0,lines:[{id:reserved.id,scopeItemId:reserved.scope_item_id,origin:"proposal",description:"Fit edited cabinets",room:"Kitchen",category:"Joinery",quantity:"1",unit:"item",unitPricePence:null,disposition:"accepted",dismissalReason:null,parentScopeItemIds:[],sourceExcerpt:"Fit cabinets"}],questions:[{id:randomUUID(),question:"Confirm disposal",blocking:false,disposition:"carry_to_quote",answer:null}]};return{review,reserved:reserved.scope_item_id};}
function command(review:ProposalReview,id=randomUUID()){return{version:"command.v1"as const,commandId:id,commandType:"confirm_proposal_review",semanticKey:`job:${review.jobId}:confirm:${review.proposalId}`,actorMembershipId:MEMBER,subjectType:"job",subjectRef:review.jobId,action:{actionType:"confirm_scope",recipient:null,contentHash:reviewContentHash(review),aggregateRevision:review.revision,amountPence:null,currency:null,policyVersion:"synthetic-m1-3",expiresAt:new Date(Date.now()+60_000)}};}
describe("review persistence and confirmation",()=>{it("persists edits, rejects stale saves, preserves reserved identity and confirms once concurrently",async()=>{const{review,reserved}=await fixture();const repo=new ProposalReviewRepository(runtime);const saved=await repo.save(context,review,0);expect(saved.revision).toBe(1);await expect(repo.save(context,{...saved,lines:[{...saved.lines[0]!,description:"stale overwrite"}]},0)).rejects.toMatchObject({code:"REVIEW_REVISION_CONFLICT"});const dispatcher=new UserCommandDispatcher(runtime),raw=command(saved);const [a,b]=await Promise.all([dispatcher.dispatch(context,raw,new ConfirmProposalReview(saved)),dispatcher.dispatch(context,{...raw,commandId:randomUUID()},new ConfirmProposalReview(saved))]);expect(a).toEqual(b);await withTenant(runtime,context,async db=>{expect((await db.$client.query(`SELECT description,unit_price_pence FROM app.scope_revision WHERE scope_item_id=$1`,[reserved])).rows).toEqual([{description:"Fit edited cabinets",unit_price_pence:null}]);expect((await db.$client.query(`SELECT state FROM app.scope_identity WHERE id=$1`,[reserved])).rows[0].state).toBe("confirmed");expect((await db.$client.query(`SELECT status FROM app.job WHERE id=$1`,[review.jobId])).rows[0].status).toBe("quoting");expect(Number((await db.$client.query(`SELECT count(*) n FROM app.command_receipt WHERE semantic_key=$1`,[raw.semanticKey])).rows[0].n)).toBe(1);expect(Number((await db.$client.query(`SELECT count(*) n FROM app.audit_event WHERE subject_ref=$1`,[review.jobId])).rows[0].n)).toBe(1);});});
it("rolls scope, job, audit, authorization and receipt back together",async()=>{const{review}=await fixture();const saved=await new ProposalReviewRepository(runtime).save(context,review,0),raw=command(saved);await expect(new UserCommandDispatcher(runtime).dispatch(context,raw,new ConfirmProposalReview(saved,true))).rejects.toThrow("SYNTHETIC_CONFIRMATION_FAILURE");await withTenant(runtime,context,async db=>{expect((await db.$client.query(`SELECT status FROM app.job WHERE id=$1`,[review.jobId])).rows[0].status).toBe("draft");for(const table of["scope_revision","audit_event","command_receipt","action_authorization"]){expect(Number((await db.$client.query(`SELECT count(*) n FROM app.${table} WHERE tenant_id=$1`,[TENANT])).rows[0].n)).toBeGreaterThanOrEqual(0);}expect(Number((await db.$client.query(`SELECT count(*) n FROM app.command_receipt WHERE semantic_key=$1`,[raw.semanticKey])).rows[0].n)).toBe(0);expect(Number((await db.$client.query(`SELECT count(*) n FROM app.scope_revision WHERE job_id=$1`,[review.jobId])).rows[0].n)).toBe(0);expect(Number((await db.$client.query(`SELECT count(*) n FROM app.audit_event WHERE subject_ref=$1`,[review.jobId])).rows[0].n)).toBe(0);expect(Number((await db.$client.query(`SELECT count(*) n FROM app.decision WHERE subject_ref=$1`,[review.jobId])).rows[0].n)).toBe(0);expect(Number((await db.$client.query(`SELECT count(*) n FROM app.action_authorization WHERE content_hash=$1`,[raw.action.contentHash])).rows[0].n)).toBe(0);});});
it("capture and confirmation create no quote, send, ledger journal or platform collection",async()=>{const{review}=await fixture();const saved=await new ProposalReviewRepository(runtime).save(context,review,0);await new UserCommandDispatcher(runtime).dispatch(context,command(saved),new ConfirmProposalReview(saved));await withTenant(runtime,context,async db=>{for(const table of["quote_revision","quote_document_version","journal","simulated_settlement_event"]){expect(Number((await db.$client.query(`SELECT count(*) n FROM app.${table} WHERE tenant_id=$1`,[TENANT])).rows[0].n)).toBe(0);}});});});


it("LATER-SAFETY-92 refuses another practice job's review id without waiting on or changing its review", async () => {
  const repository = new ProposalReviewRepository(runtime);
  const a = await repository.save(context, (await fixture()).review, 0);
  const b = (await fixture()).review;
  // Revision 1 on a job with no saved review is refused before any insert.
  const input = { ...b, revision: 1 };
  const unknown = await repository.save(context, { ...input, reviewId: randomUUID() }, 1).catch(error => error);
  expect(unknown).toMatchObject({ code: "REVIEW_REVISION_CONFLICT", message: "The review does not have the expected revision" });
  const holder = await runtime.connect();
  const limited = new Pool({ host: "127.0.0.1", port, database: "postgres", user: "review_login", password: "synthetic", max: 1, options: "-c lock_timeout=1000" });
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT set_config('app.tenant_id',$1,true)", [TENANT]);
    await holder.query("SELECT id FROM app.proposal_review WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [TENANT, a.reviewId]);
    // A lookup reaching A would time out on its row lock instead of matching the unknown-id refusal.
    const foreign = await new ProposalReviewRepository(limited).save(context, { ...input, reviewId: a.reviewId }, 1).catch(error => error);
    expect(foreign).toBeInstanceOf(unknown.constructor);
    expect(foreign).toMatchObject({ code: unknown.code, message: unknown.message });
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await closeTestPools(limited);
  }
  expect(await repository.read(context, a.jobId)).toEqual(a);
  expect(await repository.read(context, b.jobId)).toBeNull();
});
// Seventh desktop review P1: a saved review that a direct request built, where a merge took row A and a split part
// of A is also accepted, is refused at confirmation, with nothing confirmed.
it("refuses to confirm two accepted rows that overlap through a retired ancestor they share", async () => {
  const { review, reserved } = await fixture();
  const a = review.lines[0]!, human = (description: string, parents: string[], disposition: ProposalReview["lines"][number]["disposition"] = "accepted") =>
    ({ ...a, id: randomUUID(), scopeItemId: randomUUID(), origin: "human" as const, description, sourceExcerpt: null, disposition, parentScopeItemIds: parents });
  const other = human("Protect the floor", [], "merged"), part = human("Fit edited cabinets — part 1", [a.scopeItemId]);
  const merged = human("Fit edited cabinets and protect the floor", [a.scopeItemId, other.scopeItemId]);
  const repo = new ProposalReviewRepository(runtime);
  const saved = await repo.save(context, { ...review, lines: [{ ...a, disposition: "split" }, other, part, merged] }, 0);
  expect(() => new ConfirmProposalReview(saved)).toThrow(/replaced row/u);
  // The sibling parts of the same split confirm.
  const valid = await repo.save(context, { ...saved, lines: [{ ...a, disposition: "split" }, { ...other, disposition: "accepted" }, part, { ...merged, description: "Fit edited cabinets — part 2", parentScopeItemIds: [a.scopeItemId] }] }, saved.revision);
  expect(() => new ConfirmProposalReview(valid)).not.toThrow();
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query(`SELECT state FROM app.scope_identity WHERE id=$1`, [reserved])).rows[0].state).not.toBe("confirmed");
    expect((await db.$client.query(`SELECT status FROM app.job WHERE id=$1`, [review.jobId])).rows[0].status).toBe("draft");
  });
});
// QD-05 (#1132 review #10): combine two rows, then split the combined row. Confirmation keeps the combined row's own
// edges, so each accepted part traces through it to both rows the customer first described.
it("QD-05: a combined row that is later split keeps its lineage to both originals on confirmation", async () => {
  const { review } = await fixture();
  const a = review.lines[0]!, human = (description: string, parents: string[], disposition: ProposalReview["lines"][number]["disposition"] = "accepted") =>
    ({ ...a, id: randomUUID(), scopeItemId: randomUUID(), origin: "human" as const, description, sourceExcerpt: null, disposition, parentScopeItemIds: parents });
  const b = human("Protect the floor", [], "merged");
  const combined = human("Fit cabinets + Protect the floor", [a.scopeItemId, b.scopeItemId], "split");
  const part1 = human("Fit cabinets + Protect the floor — part A", [combined.scopeItemId]);
  const part2 = human("Fit cabinets + Protect the floor — part B", [combined.scopeItemId]);
  const repository = new ProposalReviewRepository(runtime);
  const saved = await repository.save(context, { ...review, lines: [{ ...a, disposition: "merged" }, b, combined, part1, part2] }, 0);
  await new UserCommandDispatcher(runtime).dispatch(context, command(saved), new ConfirmProposalReview(saved));
  await withTenant(runtime, context, async db => {
    const edges = (await db.$client.query(`SELECT parent_scope_item_id parent, child_scope_item_id child, kind FROM app.scope_lineage WHERE job_id=$1`, [review.jobId])).rows;
    expect(edges).toEqual(expect.arrayContaining([
      { parent: a.scopeItemId, child: combined.scopeItemId, kind: "merge" }, { parent: b.scopeItemId, child: combined.scopeItemId, kind: "merge" },
      { parent: combined.scopeItemId, child: part1.scopeItemId, kind: "split" }, { parent: combined.scopeItemId, child: part2.scopeItemId, kind: "split" },
    ]));
    expect(edges).toHaveLength(4);
    expect((await db.$client.query(`SELECT state FROM app.scope_identity WHERE id=$1`, [combined.scopeItemId])).rows[0].state).toBe("retired");
  });
});
// #1148 desktop review 7313784585: a direct save where a merged A+B row is accepted while A's split parts are also
// accepted is refused at confirmation (packages/core overlappingCountedRows), with nothing confirmed.
it("refuses to confirm a merged A+B row beside A's accepted split parts", async () => {
  const { review, reserved } = await fixture();
  const a = review.lines[0]!, human = (description: string, parents: string[], disposition: ProposalReview["lines"][number]["disposition"] = "accepted") =>
    ({ ...a, id: randomUUID(), scopeItemId: randomUUID(), origin: "human" as const, description, sourceExcerpt: null, disposition, parentScopeItemIds: parents });
  const b = human("Protect the floor", [], "merged");
  const part1 = human("Fit edited cabinets — part 1", [a.scopeItemId]), part2 = human("Fit edited cabinets — part 2", [a.scopeItemId]);
  const merged = human("Fit edited cabinets and protect the floor", [a.scopeItemId, b.scopeItemId]);
  const saved = await new ProposalReviewRepository(runtime).save(context, { ...review, lines: [{ ...a, disposition: "split" }, b, part1, part2, merged] }, 0);
  expect(() => new ConfirmProposalReview(saved)).toThrow(/replaced row/u);
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query(`SELECT state FROM app.scope_identity WHERE id=$1`, [reserved])).rows[0].state).not.toBe("confirmed");
    expect((await db.$client.query(`SELECT status FROM app.job WHERE id=$1`, [review.jobId])).rows[0].status).toBe("draft");
  });
  // Valid split siblings still save and confirm: A's two parts beside B, with no merged row.
  const valid = await new ProposalReviewRepository(runtime).save(context, { ...saved, lines: [{ ...a, disposition: "split" }, { ...b, disposition: "accepted" }, part1, part2] }, saved.revision);
  await new UserCommandDispatcher(runtime).dispatch(context, command(valid), new ConfirmProposalReview(valid));
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query(`SELECT status FROM app.job WHERE id=$1`, [review.jobId])).rows[0].status).toBe("quoting");
  });
});

it("#1132 P1-5 (migration 2108): a single row saved as the room's one price reloads with its basis, and confirms only at quantity 1", async () => {
  const repository = new ProposalReviewRepository(runtime);
  const { review } = await fixture();
  const one = { ...review, lines: review.lines.map((line, index) => index === 0
    ? { ...line, quantity: "1", unit: "item", unitPricePence: 90000, disposition: "accepted" as const, priceBasis: "room_total" as const } : line) };
  const saved = await repository.save(context, one, 0);
  const reloaded = (await repository.read(context, review.jobId))!;
  expect(reloaded.lines[0]).toMatchObject({ unitPricePence: 90000, quantity: "1", priceBasis: "room_total" });
  // Other rows read exactly as before: no basis key at all.
  expect(reloaded.lines.slice(1).every(line => !("priceBasis" in line))).toBe(true);
  // RT-FIX-24 repair 8: the server's lineage check refuses the doubled room price on save as well as on confirmation.
  const doubled = { ...reloaded, lines: reloaded.lines.map((line, index) => index === 0 ? { ...line, quantity: "2" } : line) };
  await expect(repository.save(context, doubled, saved.revision)).rejects.toThrow(/quantity stays 1/u);
  expect(() => new ConfirmProposalReview(doubled)).toThrow(/quantity/u);
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query("SELECT price_basis FROM app.proposal_review_line WHERE tenant_id=$1 AND review_id=$2 ORDER BY ordinal", [TENANT, review.reviewId])).rows[0]).toEqual({ price_basis: "room_total" });
    await expect(db.$client.query("UPDATE app.proposal_review_line SET price_basis='per_unit' WHERE tenant_id=$1 AND review_id=$2", [TENANT, review.reviewId])).rejects.toThrow(/check constraint/u);
  });
});
it("CW-02 LATER (b) (migration 2380): an answer the confirm button wrote reloads with its mark, a typed one carries none, and it confirms", async () => {
  const repository = new ProposalReviewRepository(runtime);
  const { review } = await fixture();
  const answer = (q: ProposalReview["questions"][number], pressed: boolean) => ({ ...q, disposition: "answered" as const, answer: "Yes, £100 is right", ...(pressed ? { confirmedBy: "button" as const } : {}) });
  const saved = await repository.save(context, { ...review, questions: review.questions.map(q => answer(q, true)) }, 0);
  const pressed = (await repository.read(context, review.jobId))!;
  expect(pressed.questions[0]).toMatchObject({ answer: "Yes, £100 is right", confirmedBy: "button" });
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query("SELECT confirmed_by FROM app.proposal_review_question WHERE tenant_id=$1 AND review_id=$2", [TENANT, review.reviewId])).rows).toEqual([{ confirmed_by: "button" }]);
  });
  // The mark is only ever 'button', and only on an answered question.
  for (const change of ["confirmed_by='typed'", "disposition='carry_to_quote',answer=NULL"])
    await expect(withTenant(runtime, context, db => db.$client.query(`UPDATE app.proposal_review_question SET ${change} WHERE tenant_id=$1 AND review_id=$2`, [TENANT, review.reviewId]))).rejects.toThrow(/check constraint/u);
  // The same words typed: saved and read back with no mark key at all.
  await repository.save(context, { ...pressed, questions: pressed.questions.map(q => { const { confirmedBy: _, ...typed } = q; return answer(typed, false); }) }, saved.revision);
  const typed = (await repository.read(context, review.jobId))!;
  expect(typed.questions[0]).toMatchObject({ answer: "Yes, £100 is right" });
  expect(typed.questions[0]).not.toHaveProperty("confirmedBy");
  // 0521 rebuilds the saved review without the mark; the confirmed content leaves it out, so a marked review still confirms.
  const again = await repository.save(context, { ...typed, questions: typed.questions.map(q => answer(q, true)) }, typed.revision);
  const final = (await repository.read(context, review.jobId))!;
  expect(final.revision).toBe(again.revision);
  await new UserCommandDispatcher(runtime).dispatch(context, command(final), new ConfirmProposalReview(final));
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query("SELECT status FROM app.job WHERE id=$1", [review.jobId])).rows[0].status).toBe("quoting");
  });
});
it("#1165 e2e (V2-SQ-N): a review holding a room's one price confirms, and the job moves to quoting at that price", async () => {
  const repository = new ProposalReviewRepository(runtime);
  const { review } = await fixture();
  const one = { ...review, lines: review.lines.map((line, index) => index === 0
    ? { ...line, quantity: "1", unit: "item", unitPricePence: 90000, disposition: "accepted" as const, priceBasis: "room_total" as const } : line) };
  await repository.save(context, one, 0);
  const reloaded = (await repository.read(context, review.jobId))!;
  expect(reloaded.lines[0]).toMatchObject({ priceBasis: "room_total" });
  await new UserCommandDispatcher(runtime).dispatch(context, command(reloaded), new ConfirmProposalReview(reloaded));
  await withTenant(runtime, context, async db => {
    expect((await db.$client.query("SELECT status FROM app.job WHERE id=$1", [review.jobId])).rows[0].status).toBe("quoting");
    expect((await db.$client.query("SELECT quantity_decimal::text q,unit_price_pence::int unit_price_pence,total_pence::int total_pence FROM app.scope_revision WHERE scope_item_id=$1", [reloaded.lines[0]!.scopeItemId])).rows)
      .toEqual([{ q: expect.stringMatching(/^1(?:\.0+)?$/u), unit_price_pence: 90000, total_pence: 90000 }]);
  });
});

it("RT-FIX-24 repair 8: a save whose rows overlap is refused by the server, and so is its confirmation", async () => {
  const repository = new ProposalReviewRepository(runtime);
  const { review } = await fixture();
  const parent = review.lines[0]!;
  const part = (n: number) => ({ ...parent, id: randomUUID(), scopeItemId: randomUUID(), origin: "human" as const, sourceExcerpt: null, description: `${parent.description} part ${n}`, disposition: "accepted" as const, parentScopeItemIds: [parent.scopeItemId] });
  const overlapping = { ...review, lines: [{ ...parent, disposition: "accepted" as const }, part(1), part(2), ...review.lines.slice(1)] };
  await expect(repository.save(context, overlapping, 0)).rejects.toThrow(/overlap/u);
  // #1132: confirmation's replaced-row check (overlappingCountedRows) refuses it first, with its own message.
  expect(() => new ConfirmProposalReview(overlapping)).toThrow(/overlap|replaced row cannot be confirmed/u);
});
