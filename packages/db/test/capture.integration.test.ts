import { issuePracticeSession, authenticatePracticeSession, PracticeAccessError, DEMO_TENANT_ID, DEMO_IDENTITY_USER_ID, DEMO_ACCOUNT_ID, DEMO_MEMBERSHIP_ID } from "../src/index.js";
import { testBoundTenantContext } from "./tenant-context-test-utils.js";
import { jobDoorsActor } from "./lp-job-doors-fixtures.js";
import type { VerifiedTenantContext } from "../src/tenant-context.js";
import { CaptureService } from "../../../apps/api/src/capture/capture.service.js";
import { closeTestPools, freePort } from "./pool-test-utils.js";
import { mkdtemp,rm } from "node:fs/promises";import{tmpdir}from"node:os";import{join}from"node:path";import EmbeddedPostgres from"embedded-postgres";import{Pool}from"pg";import{afterAll,beforeAll,describe,expect,it,vi}from"vitest";import{CaptureRepository,migrate,withTenant}from"../src/index.js";
const TENANT="10000000-0000-4000-8000-000000000001",CAPTURE="20000000-0000-4000-8000-000000000002";let context:VerifiedTenantContext;let pg:EmbeddedPostgres,admin:Pool,runtime:Pool,dir:string;
beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),"capture-pg-"));const port=await freePort(56000,500);pg=new EmbeddedPostgres({databaseDir:dir,port,user:"postgres",password:"synthetic-test-only",persistent:false,createPostgresUser:process.getuid?.()===0,initdbFlags:["--lc-messages=C","--encoding=UTF8"],onLog:()=>undefined});await pg.initialise();await pg.start();await pg.createDatabase("jobguard_synthetic_demo");admin=new Pool({database:"jobguard_synthetic_demo",host:"127.0.0.1",port,user:"postgres",password:"synthetic-test-only"});await migrate(admin);const actor=await jobDoorsActor(admin,TENANT);context=await testBoundTenantContext(admin,TENANT,actor.member);await admin.query(`CREATE ROLE capture_login LOGIN PASSWORD 'synthetic' NOSUPERUSER NOBYPASSRLS;GRANT jobguard_runtime TO capture_login;`);runtime=new Pool({host:"127.0.0.1",port,database:"jobguard_synthetic_demo",user:"capture_login",password:"synthetic"});},60000);afterAll(async()=>{await closeTestPools(runtime,admin);await pg?.stop();await rm(dir,{recursive:true,force:true});});
const span={kind:"extracted"as const,span:{sourceId:CAPTURE,sourceVersion:1 as const,start:5,end:9}};const proposal={title:{value:"Test",provenance:span},lines:[{description:{value:"Test",provenance:span},quantity:{value:null,provenance:{kind:"defaulted"as const,note:"missing"}},unit:{value:null,provenance:{kind:"defaulted"as const,note:"missing"}},unitPricePence:{value:null,provenance:{kind:"defaulted"as const,note:"unknown"}}}],materials:[],questions:[]};
describe("capture persistence",()=>{it("atomically reserves scope and is idempotent without commercial output",async()=>{const repo=new CaptureRepository(runtime);const input={captureId:CAPTURE,text:"JOB:Test item",proposal,promptVersion:"v1",schemaVersion:"v1",model:"fixture"};const first=await repo.persist(context,input);const retry=await repo.persist(context,input);expect(retry.job_id).toBe(first.job_id);await withTenant(runtime,context,async db=>{expect((await db.$client.query("SELECT count(*)::int n FROM app.proposal_line")).rows[0].n).toBe(1);expect((await db.$client.query("SELECT count(*)::int n FROM app.scope_revision")).rows[0].n).toBe(0);expect((await db.$client.query("SELECT count(*)::int n FROM app.action_outbox")).rows[0].n).toBe(0);});await expect(repo.persist(context,{...input,text:"JOB:Changed"})).rejects.toMatchObject({code:"CAPTURE_ID_REUSED"});});});
describe("RT-FIX-19 capture replay across parser revisions",()=>{it("an exact retry of a capture stored by an earlier parser revision is found for replay before drafting again",async()=>{const repo=new CaptureRepository(runtime);const captureId="20000000-0000-4000-8000-000000000019";const at={kind:"extracted"as const,span:{sourceId:captureId,sourceVersion:1 as const,start:5,end:9}};const base={...proposal,title:{value:"Test",provenance:at},lines:proposal.lines.map(line=>({...line,description:{value:"Test",provenance:at}}))};const input={captureId,text:"JOB:Test item",proposal:base,promptVersion:"v1",schemaVersion:"v1",model:"fixture"};const stored=await repo.persist(context,input);
  // The current parser regenerates a different proposal from the same request (an extra question here).
  const regenerated={...base,questions:[...base.questions,{question:{value:"Which work is this price for?",provenance:{kind:"inferred"as const,note:"newer parser revision"}}}]};
  // The stricter persist contract (L012) is unchanged: a different proposal for the same id is still refused there.
  await expect(repo.persist(context,{...input,proposal:regenerated})).rejects.toMatchObject({code:"CAPTURE_ID_REUSED"});
  const {proposal:_drafted,...request}=input;const replay=await repo.findExactRetry(context,request);expect(replay?.job_id).toBe(stored.job_id);expect(replay?.proposal).toEqual(base);
  expect(await repo.findExactRetry(context,{...request,text:"JOB:Changed"})).toBeNull();expect(await repo.findExactRetry(context,{...request,model:"fixture-v2"})).toBeNull();
  await withTenant(runtime,context,async db=>{expect((await db.$client.query("SELECT count(*)::int n FROM app.job_record_proposal WHERE capture_id=$1",[captureId])).rows[0].n).toBe(1);expect((await db.$client.query("SELECT count(*)::int n FROM app.proposal_line pl JOIN app.job_record_proposal p ON p.id=pl.proposal_id WHERE p.capture_id=$1",[captureId])).rows[0].n).toBe(1);});
  // A different request with the same capture id is still refused.
  await expect(repo.persist(context,{...input,proposal:regenerated,text:"JOB:Changed"})).rejects.toMatchObject({code:"CAPTURE_ID_REUSED"});});});

describe("browser-local transcript persistence", () => {
  it("stores an old client's capture request without the deleted raw transcript", async () => {
    const captureId = "20000000-0000-4000-8000-000000000005", repo = new CaptureRepository(runtime);
    const text = "Kitchen fit two new sockets at 85 pounds each";
    const acquisition = { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true,
      audioUploaded: false, audioStored: false, humanEdited: true };
    const saved = await new CaptureService(repo).capture(context, {
      contractVersion: "job_capture_v1", requested_tenant_id: TENANT, captureId, fixtureId: "deterministic-local-v1",
      source: { kind: "browser_local_transcript", text, acquisition: { ...acquisition,
        rawFinalText: "Kitchen for Mr Zephyrquill fit two new sockets at 85 pounds each" } },
    });
    const stored = await withTenant(runtime, context, async db => (await db.$client.query(
      "SELECT content_text,acquisition_metadata FROM app.capture_source WHERE id=$1", [captureId])).rows[0]);
    expect(stored).toEqual({ content_text: text, acquisition_metadata: acquisition });
    expect(stored.acquisition_metadata).not.toHaveProperty("rawFinalText");
    expect(JSON.stringify(saved)).not.toMatch(/rawFinalText|Zephyrquill/u);
    expect(JSON.stringify(await repo.readByJob(context, saved.job_id))).not.toMatch(/rawFinalText|Zephyrquill/u);
  });

  it.each([false, true])("strips raw text from old clients before storage and readback (edited=%s)", async humanEdited => {
    const captureId = humanEdited ? "20000000-0000-4000-8000-000000000004" : "20000000-0000-4000-8000-000000000003";
    const text = "JOB:Test item";
    const localSpan = { kind: "extracted" as const, span: { sourceId: captureId, sourceVersion: 1 as const, start: 5, end: 9 } };
    const localProposal = { ...proposal, title: { value: "Test", provenance: localSpan },
      lines: proposal.lines.map(line => ({ ...line, description: { value: "Test", provenance: localSpan } })) };
    const acquisition = { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true,
      audioUploaded: false, audioStored: false, humanEdited };
    // Call persistence directly too: it must protect callers that bypass the HTTP schema.
    const input = { captureId, text, sourceKind: "browser_local_transcript" as const,
      acquisition: { ...acquisition, rawFinalText: humanEdited ? "JOB:Test for Mr Zephyrquill item" : text },
      proposal: localProposal, promptVersion: "v1", schemaVersion: "v1", model: "fixture" };
    const repo = new CaptureRepository(runtime), saved = await repo.persist(context, input);
    const row = await withTenant(runtime, context, async db => (await db.$client.query(
      "SELECT kind,content_text,acquisition_metadata,audio_byte_length FROM app.capture_source WHERE id=$1", [captureId])).rows[0]);
    expect(row).toEqual({ kind: "browser_local_transcript", content_text: text, acquisition_metadata: acquisition, audio_byte_length: 0 });
    expect(row.acquisition_metadata).not.toHaveProperty("rawFinalText");
    const read = await repo.readByJob(context, saved.job_id);
    expect(read).toMatchObject({ source_kind: "browser_local_transcript", acquisition_metadata: acquisition });
    expect(read!.acquisition_metadata).not.toHaveProperty("rawFinalText");
    expect(JSON.stringify(read)).not.toContain("Zephyrquill");
    expect((await repo.persist(context, { ...input, acquisition })).id).toBe(saved.id);
    const oldClientRetry = await repo.persist(context, { ...input, acquisition: { ...acquisition, rawFinalText: "Different deleted private words" } });
    expect(oldClientRetry.id).toBe(saved.id);
    expect(JSON.stringify(oldClientRetry)).not.toContain("rawFinalText");
    // RT-FIX-19 round 7 (review 7303375800 P2): a legacy row that still stores rawFinalText replays through the retry
    // lookup when only that retired field differs, and is missed when a retained field (humanEdited) differs.
    await admin.query("ALTER TABLE app.capture_source DISABLE TRIGGER capture_source_immutable");
    await admin.query("UPDATE app.capture_source SET acquisition_metadata = acquisition_metadata || jsonb_build_object('rawFinalText', 'Legacy private words') WHERE id=$1", [captureId]);
    await admin.query("ALTER TABLE app.capture_source ENABLE TRIGGER capture_source_immutable");
    const lookup = { captureId, text, sourceKind: "browser_local_transcript" as const, promptVersion: "v1", schemaVersion: "v1", model: "fixture" };
    expect((await repo.findExactRetry(context, { ...lookup, acquisition: { ...acquisition, rawFinalText: "Other private words" } }))?.id).toBe(saved.id);
    expect(await repo.findExactRetry(context, { ...lookup, acquisition: { ...acquisition, humanEdited: !humanEdited } })).toBeNull();
  });
});


describe("practice capture retry ownership", () => {
  it("refuses another session with typed NOT_FOUND and preserves the owner's retry", async () => {
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    try {
      await admin.query("INSERT INTO control_plane.tenant(id) VALUES($1)", [DEMO_TENANT_ID]);
      await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [DEMO_IDENTITY_USER_ID]);
      await admin.query("INSERT INTO app.account(id,tenant_id,name) VALUES($1,$2,'Fictional practice builder')", [DEMO_ACCOUNT_ID, DEMO_TENANT_ID]);
      await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'owner')",
        [DEMO_MEMBERSHIP_ID, DEMO_TENANT_ID, DEMO_ACCOUNT_ID, DEMO_IDENTITY_USER_ID]);
      const tokens = [await issuePracticeSession(runtime), await issuePracticeSession(runtime)];
      const a = await authenticatePracticeSession(runtime, tokens[0]);
      const b = await authenticatePracticeSession(runtime, tokens[1]);
      const repo = new CaptureRepository(runtime);
      const input = { captureId: CAPTURE, text: "JOB:Test item", proposal, promptVersion: "v1", schemaVersion: "v1", model: "fixture", practiceSessionDigest: a.digest };
      const saved = await repo.persist(a.context, input);
      // Check ownership before payload comparison too: changed input must not reveal a conflict.
      for (const text of [input.text, "JOB:Changed"]) {
        await expect(repo.persist(b.context, { ...input, text, practiceSessionDigest: b.digest }))
          .rejects.toBeInstanceOf(PracticeAccessError);
        await expect(repo.persist(b.context, { ...input, text, practiceSessionDigest: b.digest }))
          .rejects.toMatchObject({ code: "NOT_FOUND", message: "NOT_FOUND" });
      }
      expect((await repo.persist(a.context, input)).job_id).toBe(saved.job_id);
      await expect(repo.persist(a.context, { ...input, practiceSessionDigest: "0".repeat(64) }))
        .rejects.toBeInstanceOf(PracticeAccessError);
      await expect(repo.persist(a.context, { ...input, practiceSessionDigest: "0".repeat(64) }))
        .rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
