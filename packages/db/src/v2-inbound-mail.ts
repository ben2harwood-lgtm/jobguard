import { randomBytes, randomUUID, createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { supplierFixtureIds } from "@jobguard/core";
import { V2EncryptedFiles, V2FileKeyError } from "@jobguard/storage";
import { appendAuditBatch } from "./audit.js";
import { lockedSourceOfferSql, refuseLockedSourceOffer } from "./job-work-state-sources.js";
import { practiceMaterialPool, type authenticatePracticeSession } from "./practice-session.js";
import { SupplierDocumentRepository } from "./supplier-document-repository.js";
import { withTenant, type TenantTransaction } from "./tenant-context.js";
import { checkForwardedFile } from "./v2-inbound-file-check.js";
import { requireLiveJob, runStoredCommand } from "./watchdog.js";

const base = z.object({
  version: z.literal("v2-inbound-mail.v1"), commandId: z.guid(),
  expectedVersion: z.number().int().nonnegative(),
}).strict();
export const inboundAddressCommand = base;
// K6B: one forwarded file may travel in the practice message as base64 (10 MB of bytes at most). Metadata-only
// attachments still wait as before. No paths or URLs enter the practice catcher.
const attachmentName = z.object({ name: z.string().max(200) }).strict();
const attachmentFile = z.object({
  name: z.string().trim().min(1).max(200), contentType: z.string().max(100),
  data: z.string().max(13_981_020).regex(/^[A-Za-z0-9+/]*={0,2}$/u),
}).strict();
type AttachmentFile = z.infer<typeof attachmentFile>;
export const inboundReceiveCommand = base.extend({
  recipient: z.email().max(200), messageId: z.string().min(1).max(200),
  sender: z.email().max(200), subject: z.string().max(500), body: z.string().max(10000),
  fixtureId: z.string().max(100).optional(),
  attachments: z.array(z.union([attachmentFile, attachmentName])).max(20).default([])
    .refine(list => !list.some(entry => "data" in entry) || list.length === 1, "Forward one file per message"),
});
export const inboundItemCommand = base.extend({
  itemId: z.guid(), action: z.enum(["file", "dismiss"]), jobId: z.guid().optional(),
  // K6B: what a forwarded file is filed as. Fixture mail keeps its fixture's own type.
  documentType: z.enum(["invoice", "credit"]).optional(),
}).superRefine((input, ctx) => {
  if (input.action === "file" && !input.jobId) ctx.addIssue({ code: "custom", message: "Choose a job", path: ["jobId"] });
});
// The authenticated practice session, as blank-practice-company.ts types it.
type Principal = Awaited<ReturnType<typeof authenticatePracticeSession>>;
type Item = { id: string; state: string; revision: number; fixture_id: string | null; job_id: string | null; document_id: string | null };
type Attachment = { id: string; check_result: string; sha256: string; media_type: string; byte_length: number; page_count: number };
type SealedFile = { name: string; declaredType: string; byteLength: number; sha256: string }
  & ({ refused: string } | { refused: null; mediaType: string; pages: number; objectKey: string; versionId: string; wrappedKey: string });
/** K6B: a filed forwarded file waits as held until the builder types its figures through the existing confirm. */
export const forwardedFileHold = "Forwarded file: check and type the figures";
export const forwardedFileIssue = "Forwarded file: type the figures from the file";
export class InboundMailError extends Error {
  constructor(readonly code: "NOT_FOUND" | "V2_ONLY" | "STALE_INBOUND" | "IDEMPOTENCY_CONFLICT" | "NEEDS_K6B" | "ITEM_CLOSED") { super(code); }
}
export function requireV2Inbound() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") throw new InboundMailError("V2_ONLY");
}
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
export function practiceMailMatch(input: { sender: string; subject: string; body: string }, jobs: Array<{ id: string; supplier: boolean }>) {
  // This is the seed's invented merchant identity, not a real sender allowlist.
  if (input.sender.toLowerCase() !== "merchant@jobguard-v2.invalid") return null;
  const text = `${input.subject}\n${input.body}`.toLowerCase();
  const references: string[] = text.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu) ?? [];
  const matched = jobs.filter(job => references.includes(job.id.toLowerCase()));
  if (references.length) return matched.length === 1 && new Set(references).size === 1 ? matched[0]!.id : null;
  const suppliers = jobs.filter(job => job.supplier);
  return suppliers.length === 1 ? suppliers[0]!.id : null;
}

/** Compose the unchanged intake's withTenant on this transaction. Only this private
 * adapter suppresses transaction ownership: errors escape to the outer rollback.
 * No business query, authorization or audit call is intercepted. */
function intakePool(pool: Pool, db: TenantTransaction): Pool {
  return new Proxy(pool, { get(target, key) {
    if (key === "connect") return async () => new Proxy(db.$client, { get(client, property) {
      if (property === "release") return () => undefined;
      if (property === "query") return async (sql: string, values?: unknown[]) => {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 };
        return client.query(sql, values);
      };
      const value = Reflect.get(client, property);
      return typeof value === "function" ? value.bind(client) : value;
    } });
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
export class V2InboundMailRepository {
  constructor(private readonly pool: Pool, private readonly files: V2EncryptedFiles | undefined = V2EncryptedFiles.fromEnvironment()) {}
  private async transaction<T>(principal: Principal, work: (db: TenantTransaction) => Promise<T>) {
    requireV2Inbound();
    return withTenant(practiceMaterialPool(this.pool, principal.digest), principal.context, async db => {
      const actor = (await db.$client.query("SELECT app.current_actor() actor, app.current_firm_profile_key() firm")).rows[0];
      if (actor?.actor !== principal.membershipId || !String(actor.firm).startsWith("practice:")) throw new InboundMailError("NOT_FOUND");
      // Serialize this firm's commands before any job or audit lock.
      await db.$client.query("SELECT pg_advisory_xact_lock(hashtextextended(app.current_firm_profile_key(),2023))");
      return work(db);
    });
  }
  private async replay(db: TenantTransaction, commandId: string, input: unknown) {
    const row = (await db.$client.query("SELECT request_hash,result FROM app.v2_inbound_command WHERE command_id=$1", [commandId])).rows[0];
    if (row && row.request_hash !== hash(input)) throw new InboundMailError("IDEMPOTENCY_CONFLICT");
    return row?.result as Record<string, unknown> | undefined;
  }
  private async reserve(db: TenantTransaction, principal: Principal, commandId: string, input: unknown, result: Record<string, unknown>) {
    await db.$client.query(`INSERT INTO app.v2_inbound_command(tenant_id,firm_key,command_id,request_hash,result)
      VALUES($1,app.current_firm_profile_key(),$2,$3,$4::jsonb)`, [principal.context.tenantId, commandId, hash(input), JSON.stringify(result)]);
  }
  private async finish(db: TenantTransaction, principal: Principal, commandId: string, verb: string, subject: string, result: Record<string, unknown>) {
    // The receipt row and all domain rows are already locked before intake takes
    // the audit head. Finishing acquires no later contested business lock.
    await db.$client.query("UPDATE app.v2_inbound_command SET result=$2::jsonb WHERE command_id=$1",[commandId,JSON.stringify(result)]);
    await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${principal.membershipId}`,
      eventType: `v2.inbound.${verb}`, subjectType: "inbound_mail", subjectRef: subject,
      payload: { references: { commandId }, classifications: { action: "operational" } } }]);
    return result;
  }
  async view(principal: Principal) {
    return this.transaction(principal, async db => ({
      address: (await db.$client.query("SELECT address FROM app.v2_inbound_address")).rows[0]?.address ?? null,
      items: (await db.$client.query(`SELECT i.id,i.sender,i.subject,i.received_at,i.state,i.fixture_id,i.job_id,i.document_id,i.revision,i.filed_by,
        (SELECT jsonb_build_object('name',a.name,'mediaType',a.media_type,'byteLength',a.byte_length,'kept',a.check_result='kept','reason',a.refusal_reason)
          FROM app.v2_inbound_attachment a WHERE a.tenant_id=i.tenant_id AND a.item_id=i.id) attachment
        FROM app.v2_inbound_item i ORDER BY i.received_at,i.id`)).rows,
      jobs: (await db.$client.query("SELECT id,title FROM app.job WHERE status='live' ORDER BY title,id")).rows,
    }));
  }
  async address(principal: Principal, raw: unknown) {
    const input = inboundAddressCommand.parse(raw);
    return this.transaction(principal, async db => {
      const replay = await this.replay(db, input.commandId, input); if (replay) return replay;
      const prior = (await db.$client.query("SELECT address FROM app.v2_inbound_address")).rows[0];
      if (prior || input.expectedVersion !== 0) throw new InboundMailError("STALE_INBOUND");
      const address = `${randomBytes(18).toString("hex")}@inbound.jobguard-v2.invalid`;
      await db.$client.query(`INSERT INTO app.v2_inbound_address(tenant_id,firm_key,address,created_by) VALUES($1,app.current_firm_profile_key(),$2,$3)`, [principal.context.tenantId,address,principal.membershipId]);
      await this.reserve(db,principal,input.commandId,input,{address});
      return this.finish(db, principal, input.commandId, "address_created", input.commandId, { address });
    });
  }
  async receive(principal: Principal, raw: unknown) {
    const input = inboundReceiveCommand.parse(raw);
    return this.transaction(principal, async db => {
      const replay = await this.replay(db,input.commandId,input); if (replay) return replay;
      const address = (await db.$client.query("SELECT address FROM app.v2_inbound_address WHERE address=$1", [input.recipient.toLowerCase()])).rows[0];
      if (!address) throw new InboundMailError("NOT_FOUND");
      // A delivery identity binds its content, independent of the HTTP command ID.
      const { commandId: _id, expectedVersion: _revision, ...message } = input;
      const prior = (await db.$client.query("SELECT id,message_hash FROM app.v2_inbound_item WHERE message_id=$1",[input.messageId])).rows[0];
      if (prior) {
        if (prior.message_hash !== hash(message)) throw new InboundMailError("IDEMPOTENCY_CONFLICT");
        // Record this command's receipt too, so reusing its id for another request is refused.
        // No intake and no routing event: the delivery was already handled.
        const duplicate = { itemId: prior.id, duplicate: true };
        await this.reserve(db, principal, input.commandId, input, duplicate);
        return duplicate;
      }
      if (input.expectedVersion !== 0) throw new InboundMailError("STALE_INBOUND");
      const file = input.attachments.find((entry): entry is AttachmentFile => "data" in entry);
      const fixture = file ? z.never().safeParse(input.fixtureId) : z.enum(supplierFixtureIds).safeParse(input.fixtureId);
      const id = randomUUID(), attachmentId = randomUUID();
      // A forwarded file is checked and sealed before its rows; a refused one keeps nothing and waits with its reason.
      const sealed = file ? await this.seal(principal.context.tenantId, attachmentId, file) : null;
      const needsK6B = sealed ? sealed.refused !== null : !fixture.success || input.attachments.length > 0;
      const candidates = (await db.$client.query<{ id: string; supplier: boolean }>(`SELECT j.id,EXISTS(
        SELECT 1 FROM app.material_requirement r JOIN app.merchant_sku s ON(s.tenant_id,s.id)=(r.tenant_id,r.sku_id)
        JOIN app.merchant m ON(m.tenant_id,m.id)=(s.tenant_id,s.merchant_id)
        WHERE (r.tenant_id,r.job_id)=(j.tenant_id,j.id) AND m.name='Fictional Teacup Tile Merchant') supplier
        FROM app.job j WHERE j.status='live'`)).rows;
      // A forwarded file is never filed on its own: the builder chooses its job and what it is.
      const jobId = needsK6B || sealed ? null : practiceMailMatch(input,candidates);
      await db.$client.query(`INSERT INTO app.v2_inbound_item(tenant_id,firm_key,id,message_id,message_hash,sender,subject,fixture_id,state)
        VALUES($1,app.current_firm_profile_key(),$2,$3,$4,$5,$6,$7,$8)`,
        [principal.context.tenantId,id,input.messageId,hash(message),input.sender,input.subject,fixture.success?fixture.data:null,needsK6B?"needs_k6b":"needs_job"]);
      if (sealed) await db.$client.query(`INSERT INTO app.v2_inbound_attachment(tenant_id,firm_key,id,item_id,name,declared_type,byte_length,sha256,
        check_result,refusal_reason,media_type,page_count,object_key,object_version,wrapped_key)
        VALUES($1,app.current_firm_profile_key(),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [principal.context.tenantId,attachmentId,id,sealed.name,sealed.declaredType,sealed.byteLength,sealed.sha256,
          sealed.refused===null?"kept":"refused",sealed.refused,
          ...(sealed.refused===null?[sealed.mediaType,sealed.pages,sealed.objectKey,sealed.versionId,sealed.wrappedKey]:[null,null,null,null,null])]);
      // intake owns its own existing supplier_document.intake audit event. This
      // command adds exactly one v2.inbound.received event; both commit together.
      await this.reserve(db,principal,input.commandId,input,{itemId:id});
      const filed = jobId ? await this.file(db,principal,id,jobId,0) : null;
      return this.finish(db,principal,input.commandId,"received",id,{ itemId:id, state:filed?"filed":needsK6B?"needs_k6b":"needs_job", documentId:filed });
    });
  }
  private async seal(tenantId: string, attachmentId: string, file: AttachmentFile): Promise<SealedFile> {
    const bytes = Buffer.from(file.data, "base64");
    const base = { name: file.name, declaredType: file.contentType, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const check = await checkForwardedFile(file.contentType, bytes);
    if (!check.ok) return { ...base, refused: check.reason };
    // Never plaintext: with no V2 file store or no usable key, the file is refused and nothing is written.
    if (!this.files) return { ...base, refused: "File storage is not set up here, so the file was not kept" };
    try {
      const stored = await this.files.put(`v2-inbound/${tenantId}/${attachmentId}`, check.mediaType, bytes);
      return { ...base, refused: null, mediaType: check.mediaType, pages: check.pages, objectKey: stored.objectKey, versionId: stored.versionId, wrappedKey: stored.wrappedKey };
    } catch (error) {
      if (error instanceof V2FileKeyError) return { ...base, refused: "The file key is missing or unsafe, so the file was not kept" };
      throw error;
    }
  }
  /** K6B filing: main's supplier document and its first version, written under main's own constraints, triggers,
   * live-job check, locked-offer check, watchdog command claim and audit event type. The document waits as held with
   * one empty proposal, so main's confirm (disposition manual_transcription) takes the builder's typed figures. */
  private async fileForwarded(db: TenantTransaction, principal: Principal, itemId: string, attachment: Attachment, jobId: string, documentType: "invoice" | "credit") {
    const tenantId = principal.context.tenantId;
    await requireLiveJob(db, jobId);
    const result = await runStoredCommand(db, { tenantId, jobId, kind: "supplier_document.intake", commandId: itemId,
      request: { forwardedFile: attachment.id, sha256: attachment.sha256, documentType } }, { work: async () => {
      if (documentType === "invoice") refuseLockedSourceOffer((await db.$client.query(
        `SELECT $1::uuid tenant,${lockedSourceOfferSql("$2")} offer`, [tenantId, jobId])).rows[0]?.offer);
      const prior = (await db.$client.query<{ id: string }>(`SELECT id FROM app.supplier_document WHERE tenant_id=$1 AND job_id=$2
        AND supplier_context='forwarded-mail' AND document_type=$3 AND content_hash=$4`, [tenantId, jobId, documentType, attachment.sha256])).rows[0];
      if (prior) return { documentId: prior.id, result: "duplicate" };
      const documentId = randomUUID(), versionId = randomUUID();
      await db.$client.query(`INSERT INTO app.supplier_document(id,tenant_id,job_id,supplier_context,document_type,document_number,content_hash,status,hold_reason)
        VALUES($1,$2,$3,'forwarded-mail',$4,NULL,$5,'held',$6)`, [documentId, tenantId, jobId, documentType, attachment.sha256, forwardedFileHold]);
      await db.$client.query(`INSERT INTO app.supplier_document_version(id,tenant_id,job_id,document_id,version,media_type,byte_length,content_hash,page_count)
        VALUES($1,$2,$3,$4,1,$5,$6,$7,$8)`, [versionId, tenantId, jobId, documentId, attachment.media_type, attachment.byte_length, attachment.sha256, attachment.page_count]);
      await db.$client.query(`INSERT INTO app.supplier_fact_proposal(id,tenant_id,job_id,document_id,document_version_id,revision,parser_version,source_hash,
        document_type,quantity_decimal,unit_price_pence,net_pence,source_page,span_start,span_end,source_region,issues)
        VALUES($1,$2,$3,$4,$5,1,'v2-forwarded-file.v1',$6,$7,NULL,NULL,NULL,1,0,0,'Whole forwarded file',$8::jsonb)`,
        [randomUUID(), tenantId, jobId, documentId, versionId, attachment.sha256, documentType, JSON.stringify([forwardedFileIssue])]);
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${principal.membershipId}`,
        eventType: "supplier_document.intake", subjectType: "job", subjectRef: jobId,
        payload: { references: { documentId }, hashes: { contentHash: attachment.sha256 }, classifications: { action: "operational" } } }]);
      return { documentId, result: "held" };
    } });
    return result.documentId;
  }
  private async file(db: TenantTransaction, principal: Principal, itemId: string, jobId: string, revision: number, documentType: "invoice" | "credit" = "invoice") {
    const item = (await db.$client.query<Item>("SELECT * FROM app.v2_inbound_item WHERE id=$1 FOR UPDATE",[itemId])).rows[0];
    const job = (await db.$client.query("SELECT id FROM app.job WHERE id=$1 AND status='live'",[jobId])).rows[0];
    if (!item || !job) throw new InboundMailError("NOT_FOUND");
    const attachment = (await db.$client.query<Attachment>("SELECT * FROM app.v2_inbound_attachment WHERE item_id=$1",[itemId])).rows[0];
    const kept = attachment?.check_result === "kept";
    if (item.state === "needs_k6b" || (!item.fixture_id && !kept)) throw new InboundMailError("NEEDS_K6B");
    if (item.state !== "needs_job") throw new InboundMailError("ITEM_CLOSED");
    if (item.revision !== revision) throw new InboundMailError("STALE_INBOUND");
    if (kept) {
      const documentId = await this.fileForwarded(db, principal, itemId, attachment, jobId, documentType);
      await db.$client.query(`UPDATE app.v2_inbound_item SET state='filed',job_id=$2,document_id=$3,filed_by=$4,revision=revision+1 WHERE id=$1`,[itemId,jobId,documentId,principal.membershipId]);
      return documentId;
    }
    const intakeRevision = Number((await db.$client.query("SELECT count(*) n FROM app.supplier_document_intake WHERE tenant_id=$1 AND job_id=$2",[principal.context.tenantId,jobId])).rows[0].n);
    const result = await new SupplierDocumentRepository(intakePool(this.pool,db)).intake(principal.context,jobId,{
      version:"supplier-document-intake.v1",commandId:itemId,fixtureId:z.enum(supplierFixtureIds).parse(item.fixture_id),
      channel:"fixture_mail",alias:"materials@fictional-builder.invalid",expectedRevision:intakeRevision,
    });
    await db.$client.query(`UPDATE app.v2_inbound_item SET state='filed',job_id=$2,document_id=$3,filed_by=$4,revision=revision+1 WHERE id=$1`,[itemId,jobId,result.documentId,principal.membershipId]);
    return result.documentId;
  }
  /** K6B: the builder opens a kept file to type its figures. Read only: no audit, no state change. */
  async download(principal: Principal, rawItemId: unknown, by: "item" | "document" = "item") {
    const id = z.guid().parse(rawItemId);
    return this.transaction(principal, async db => {
      // Outside review (V7): the supplier document's own editor downloads its file by document id, so the file checked
      // is always the one whose figures are typed there. The filed item names its document (one item, one document).
      // Outside review (X3): the firm is named in the query too, not left to the row policies alone (2184/2198 force
      // tenant and firm on both tables; this states the same rule where the file is chosen).
      const row = (await db.$client.query(`SELECT a.name,a.media_type,a.object_key,a.object_version,a.wrapped_key,a.sha256
        FROM app.v2_inbound_attachment a JOIN app.v2_inbound_item i ON (i.tenant_id,i.id)=(a.tenant_id,a.item_id)
        WHERE a.tenant_id=$2 AND a.firm_key=app.current_firm_profile_key() AND i.firm_key=a.firm_key
          AND ${by === "document" ? "i.document_id=$1 AND i.state='filed'" : "a.item_id=$1"} AND a.check_result='kept'`, [id, principal.context.tenantId])).rows[0];
      if (!row || !this.files) throw new InboundMailError("NOT_FOUND");
      const bytes = await this.files.read({ objectKey: row.object_key, versionId: row.object_version, wrappedKey: row.wrapped_key,
        mediaType: row.media_type, sha256: row.sha256 });
      return { name: row.name as string, mediaType: row.media_type as string, bytes };
    });
  }
  async command(principal: Principal, raw: unknown) {
    const input = inboundItemCommand.parse(raw);
    return this.transaction(principal, async db => {
      const replay=await this.replay(db,input.commandId,input); if(replay)return replay;
      await this.reserve(db,principal,input.commandId,input,{itemId:input.itemId});
      let documentId: string | null = null;
      if(input.action==="file") documentId=await this.file(db,principal,input.itemId,input.jobId!,input.expectedVersion,input.documentType);
      else {
        const item=(await db.$client.query<Item>("SELECT * FROM app.v2_inbound_item WHERE id=$1 FOR UPDATE",[input.itemId])).rows[0];
        if(!item)throw new InboundMailError("NOT_FOUND");
        if(item.revision!==input.expectedVersion)throw new InboundMailError("STALE_INBOUND");
        if(!["needs_job","needs_k6b"].includes(item.state))throw new InboundMailError("ITEM_CLOSED");
        await db.$client.query("UPDATE app.v2_inbound_item SET state='dismissed',revision=revision+1 WHERE id=$1",[input.itemId]);
      }
      return this.finish(db,principal,input.commandId,input.action==="file"?"filed":"dismissed",input.itemId,{itemId:input.itemId,documentId});
    });
  }
}
