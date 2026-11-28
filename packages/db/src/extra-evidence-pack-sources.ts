import { createHash } from "node:crypto";
import { z } from "zod";
import { extraOriginHashV1, extraSorRevisionHashV1, residentConfirmationDocumentV1, residentConfirmationStatementV1, siteExtraContentSha256V1, sha256, type EvidenceSource } from "@jobguard/core";
import { readExtraApprovalTiming } from "./extra-approval-timing.js";
import type { TenantTransaction } from "./tenant-context.js";

export class ExtraSourceError extends Error {
  constructor(readonly code: "EXTRA_SOURCE_NOT_FOUND" | "EXTRA_SOURCE_INVALID" | "EXTRA_PACK_MIGRATION_REQUIRED") { super(code); this.name = "ExtraSourceError"; }
}
export const extraSourceQueryV1 = z.object({ version: z.literal("extra-source-query.v1"), jobId: z.guid({ error: "Invalid uuid" }), extraId: z.guid({ error: "Invalid uuid" }) }).strict();
export function extraSourceQuery(raw: unknown) {
  const result = extraSourceQueryV1.safeParse(raw);
  if (!result.success) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  return result.data;
}
type NamedRecord = { content: string; record: Record<string, unknown> };
const text = (r: Record<string, unknown>, field: string): string => {
  const value = r[field]; if (typeof value !== "string" && typeof value !== "number") throw new ExtraSourceError("EXTRA_SOURCE_INVALID"); return String(value);
};
const nullableText = (r: Record<string, unknown>, field: string) => r[field] === null ? null : text(r, field);
const originColumns = "tenant_id,job_id,variation_id,job_track,kind,command_id,command_type,raising_membership_id,raising_role,raising_grant_id,raiser_assigned,server_recorded_at,device_id,device_captured_at,client_capture_id,work_order_id,work_order_revision_id,site_visit_id,evidence_id,evidence_hash,resident_confirmation_evidence_id,provenance,source_capture_kind,source_capture_hash,origin_hash";
const sorColumns = "tenant_id,id,job_id,variation_id,revision,work_order_id,work_order_revision_id,sor_version_id,sor_code,unit,rate_pence,adjustment_numerator,adjustment_denominator,coverage,excess_of_scope_item_id,instructed_quantity,claimed_quantity,quantity,net_pence,content_hash,request_hash,command_id,raising_membership_id,server_recorded_at";
const basisColumns = "tenant_id,id,job_id,variation_id,revision,pricing_basis,revision_content_hash,command_id,actor_membership_id,server_recorded_at";
// Pricing contract v2 (0784): the basis of the selected binding, every column the database hashes (bigints as exact text) plus its stored hash.
const basisV2Hashed = ["tenant_id", "id", "job_id", "variation_id", "revision", "binding_id", "pricing_basis", "command_version", "revision_content_hash", "net_pence", "work_order_id", "work_order_revision_id", "sor_version_id", "sor_code", "unit", "rate_pence",
  "adjustment_numerator", "adjustment_denominator", "coverage", "instructed_quantity", "claimed_quantity", "priced_quantity", "quote_method", "basis_note", "basis_evidence_id", "revision_reason", "revision_note", "answers_request_id", "command_id", "actor_membership_id"] as const;
const basisV2Columns = [...basisV2Hashed.map(c => ["net_pence", "rate_pence", "adjustment_numerator", "adjustment_denominator"].includes(c) ? `${c}::text ${c}` : c), "basis_version", "basis_hash", "server_recorded_at"].join(",");
const bindingColumns = "tenant_id,id,job_id,variation_id,binding_version,logical_revision,source_kind,source_revision_id,sor_revision_id,variation_revision_id,source_hash,predecessor_binding_id,command_id,actor_membership_id,server_recorded_at,binding_hash";
const priceRevisionColumns = "tenant_id,id,job_id,variation_id,scope_item_id,revision,previous_revision_id,signed_delta_pence::text signed_delta_pence,content_hash,confirmed_by_membership_id,rate_provenance_kind,rate_source_ref,rate_source_hash,rate_version,created_at";
/** The 0784 guard's encoding: 'extra-pricing-basis-hash.v2\n' then, per value, N; or S<utf8 bytes>:<text>; and SHA-256 hex. */
const basisV2Hash = (r: Record<string, unknown>) =>
  sha256(basisV2Hashed.reduce((encoded, c) => encoded + (r[c] === null ? "N;" : `S${Buffer.byteLength(text(r, c), "utf8")}:${text(r, c)};`), "extra-pricing-basis-hash.v2\n"));
const evidenceColumns = "tenant_id,id,upload_id,job_id,scope_item_id,kind,evidence_type,object_key,object_version_id,sha256,byte_length,content_type,retention_class,server_received_at,server_verified_at";
// Deliberately excludes client links, recipient addresses and tester free text.
const requestColumns = "tenant_id,id,job_id,variation_id,request_revision,binding_id,rule_version_id,contract_version_id,client_id,rule_document_hash,requirement,comparisons,net_pence,revision_hash,command_id,submitter_membership_id,server_recorded_at,request_hash";
const stepColumns = "tenant_id,id,job_id,variation_id,request_id,step_index,step_role,actor_kind,actor_membership_id,grant_id,approved_hash,approved_net_pence,command_id,server_recorded_at";
const outcomeColumns = "tenant_id,id,job_id,variation_id,request_id,kind,by_rule,reason_code,actor_kind,actor_membership_id,command_id,server_recorded_at";
/** Named canonical PostgreSQL JSON text; columns are internal constants, never request data. */
async function record(db: TenantTransaction, table: string, columns: string, where: string, values: unknown[]): Promise<NamedRecord | undefined> {
  const result = await db.$client.query<{ content: string }>(`SELECT row_to_json(t)::text content FROM (SELECT ${columns} FROM app.${table} WHERE ${where}) t`, values);
  if (result.rows.length > 1) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  const content = result.rows[0]?.content;
  return content === undefined ? undefined : { content, record: JSON.parse(content) as Record<string, unknown> };
}
export type ExtraOriginalReference = { sourceId: string; key: string; versionId: string; sha256: string; byteLength: number; contentType: string };
export type ExtraEvidenceSources = { jobId: string; extraId: string; sources: EvidenceSource[]; omissions: string[]; originalObjects: ExtraOriginalReference[] };

/** Internal read adapter only. Context is the existing withTenant transaction; no approval/client access or writer is supplied here. */
export async function loadExtraEvidenceSources(db: TenantTransaction, raw: unknown): Promise<ExtraEvidenceSources> {
  const input = extraSourceQuery(raw);
  const schema = (await db.$client.query<{ present: boolean }>("SELECT to_regclass('app.extra_evidence_pack') IS NOT NULL present")).rows[0];
  if (!schema?.present) throw new ExtraSourceError("EXTRA_PACK_MIGRATION_REQUIRED");
  const tenant = (await db.$client.query<{ tenant: string | null }>("SELECT nullif(current_setting('app.tenant_id',true),'')::uuid::text tenant")).rows[0]?.tenant;
  if (!tenant) throw new ExtraSourceError("EXTRA_SOURCE_NOT_FOUND");
  const values = [tenant, input.jobId, input.extraId];
  const origin = await record(db, "extra_origin", originColumns, "tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND job_track='contractor' AND provenance='command'", values);
  if (!origin) throw new ExtraSourceError("EXTRA_SOURCE_NOT_FOUND");
  const o = origin.record;
  const times = (await db.$client.query<{ server_text: string; device_text: string | null }>(`SELECT to_char(server_recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') server_text,to_char(device_captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') device_text FROM app.extra_origin WHERE tenant_id=$1 AND job_id=$2 AND variation_id=$3`, values)).rows[0]!;
  if (typeof o.raiser_assigned !== "boolean" && o.raiser_assigned !== null) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  const originHash = extraOriginHashV1({ tenantId: tenant, jobId: input.jobId, variationId: input.extraId, jobTrack: text(o, "job_track"), kind: text(o, "kind"), provenance: text(o, "provenance"), commandId: nullableText(o, "command_id"), commandType: nullableText(o, "command_type"), raisingMembershipId: nullableText(o, "raising_membership_id"), raisingRole: text(o, "raising_role"), raisingGrantId: nullableText(o, "raising_grant_id"), raiserAssigned: o.raiser_assigned,
    serverRecordedAt: times.server_text, deviceId: nullableText(o, "device_id"), deviceCapturedAt: times.device_text, clientCaptureId: nullableText(o, "client_capture_id"), workOrderId: nullableText(o, "work_order_id"), workOrderRevisionId: nullableText(o, "work_order_revision_id"), siteVisitId: nullableText(o, "site_visit_id"), evidenceId: nullableText(o, "evidence_id"), evidenceHash: nullableText(o, "evidence_hash"), residentConfirmationEvidenceId: nullableText(o, "resident_confirmation_evidence_id"), sourceCaptureKind: text(o, "source_capture_kind"), sourceCaptureHash: text(o, "source_capture_hash") });
  if (originHash !== text(o, "origin_hash")) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  const capture = await record(db, "variation", "tenant_id,id,job_id,scope_item_id,capture_kind,capture_text,description", "tenant_id=$1 AND job_id=$2 AND id=$3", values);
  if (!capture || sha256(text(capture.record, "capture_text")) !== text(o, "source_capture_hash")) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  const sources: EvidenceSource[] = [], omissions: string[] = [], originalObjects: ExtraOriginalReference[] = [];
  const add = (table: string, id: string, row: NamedRecord, kind: EvidenceSource["kind"], label: string, version = 1) => sources.push({ sourceId: `${table}:${id}`, version, kind, label, jobId: input.jobId, content: row.content });
  add("extra_origin", input.extraId, origin, "variation", "Persisted immutable extra origin");
  add("extra_origin_capture", input.extraId, { record: {}, content: text(capture.record, "capture_text") }, "variation", "Capture text verified against immutable origin hash; price and quantity excluded");
  const photoId = nullableText(o, "evidence_id"), confirmationId = nullableText(o, "resident_confirmation_evidence_id");
  for (const [id, type] of [[photoId, "site_photo"], [confirmationId, "resident_confirmation"]] as const) {
    if (id === null) { omissions.push(type === "site_photo" ? "Optional photo absent" : "Optional confirmation absent"); continue; }
    const object = await record(db, "evidence_object", evidenceColumns, `tenant_id=$1 AND job_id=$2 AND id=$3 AND kind='original' AND evidence_type=$4
      AND EXISTS(SELECT 1 FROM app.evidence_upload u WHERE (u.tenant_id,u.job_id,u.id)=(evidence_object.tenant_id,evidence_object.job_id,evidence_object.upload_id) AND u.state='verified' AND u.object_version_id=evidence_object.object_version_id)
      AND NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE (i.tenant_id,i.evidence_id)=(evidence_object.tenant_id,evidence_object.id))`, [tenant, input.jobId, id, type]);
    if (!object) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
    const e = object.record;
    if (e.scope_item_id !== null && e.scope_item_id !== capture.record.scope_item_id) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
    let bytes: Uint8Array | undefined;
    if (type === "resident_confirmation") {
      const contentSha256 = siteExtraContentSha256V1({ jobId: input.jobId, description: text(capture.record, "description"), note: text(capture.record, "capture_text"), photoSha256: nullableText(o, "evidence_hash") });
      if (text(e, "object_version_id") !== "resident-confirmation.v1") throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
      bytes = Buffer.from(residentConfirmationDocumentV1({ tenantId: tenant, jobId: input.jobId, confirmationId: id, contentSha256 }), "utf8");
    } else {
      if (text(e, "sha256") !== nullableText(o, "evidence_hash")) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
      originalObjects.push({ sourceId: `evidence_object:${id}`, key: text(e, "object_key"), versionId: text(e, "object_version_id"), sha256: text(e, "sha256"), byteLength: Number(e.byte_length), contentType: text(e, "content_type") });
    }
    if (bytes && (createHash("sha256").update(bytes).digest("hex") !== text(e, "sha256") || bytes.length !== Number(e.byte_length))) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
    add("evidence_object", id, { ...object, content: bytes ? JSON.stringify({ record: object.content, originalBytesBase64: Buffer.from(bytes).toString("base64") }) : object.content }, "proof", type === "site_photo" ? "Verified photo exact original version" : `${residentConfirmationStatementV1}; capture only, excludes quantity and price`);
  }
  const sor = await record(db, "extra_sor_revision", sorColumns, "tenant_id=$1 AND job_id=$2 AND variation_id=$3", values);
  // Only the origin-bound basis beside the capture's own SoR revision; a pricing-contract-v2 basis row (any revision) belongs to its binding, not to this pack source.
  const basis = await record(db, "extra_pricing_basis", basisColumns, "tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND revision=1 AND pricing_basis='server_sor' AND revision_content_hash IN(SELECT r.content_hash FROM app.extra_sor_revision r WHERE r.tenant_id=$1 AND r.job_id=$2 AND r.variation_id=$3)", values);
  if (sor) {
    const r = sor.record;
    const computed = extraSorRevisionHashV1({ tenantId: tenant, jobId: input.jobId, variationId: input.extraId, revision: text(r, "revision"), originHash, workOrderId: text(r, "work_order_id"), workOrderRevisionId: text(r, "work_order_revision_id"), sorVersionId: text(r, "sor_version_id"), sorCode: text(r, "sor_code"), unit: text(r, "unit"), ratePence: text(r, "rate_pence"), adjustmentNumerator: text(r, "adjustment_numerator"), adjustmentDenominator: text(r, "adjustment_denominator"), coverage: text(r, "coverage"), excessOfScopeItemId: nullableText(r, "excess_of_scope_item_id"), instructedQuantity: nullableText(r, "instructed_quantity"), claimedQuantity: text(r, "claimed_quantity"), quantity: text(r, "quantity"), netPence: text(r, "net_pence") });
    if (computed !== text(r, "content_hash") || !basis || text(basis.record, "revision_content_hash") !== computed || text(basis.record, "pricing_basis") !== "server_sor" || text(basis.record, "command_id") !== text(r, "command_id") || text(basis.record, "actor_membership_id") !== text(r, "raising_membership_id")) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
    add("extra_sor_revision", text(r, "id"), sor, "variation", "Origin-bound server SoR price; no repricing", Number(r.revision));
    add("extra_pricing_basis", text(basis.record, "id"), basis, "variation", "Persisted server_sor pricing basis");
  } else if (basis) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  // Select the request once. All dependent facts are qualified by that exact identity,
  // never by "latest" a second time (or by an unqualified request/extra id).
  // One SQL statement keeps request, steps and outcome in the same MVCC snapshot,
  // including when the surrounding caller uses READ COMMITTED.
  const approval = (await db.$client.query<{ request: string; steps: string[]; outcome: string | null }>(`
    SELECT row_to_json(q)::text request,
      ARRAY(SELECT row_to_json(f)::text FROM (SELECT ${stepColumns} FROM app.extra_approval_step_fact
        WHERE tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND request_id=q.id ORDER BY step_index,id) f) steps,
      (SELECT row_to_json(o)::text FROM (SELECT ${outcomeColumns} FROM app.extra_approval_outcome
        WHERE tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND request_id=q.id) o) outcome
    FROM (SELECT ${requestColumns} FROM app.extra_approval_request
      WHERE tenant_id=$1 AND job_id=$2 AND variation_id=$3 ORDER BY request_revision DESC LIMIT 1) q`, values)).rows[0];
  if (!approval) {
    omissions.push("Approval request absent; requirement and steps unavailable; approval not complete");
  } else {
    const named = (content: string): NamedRecord => ({ content, record: JSON.parse(content) as Record<string, unknown> });
    const request = named(approval.request), r = request.record, requestId = text(r, "id"), revision = Number(r.request_revision);
    add("extra_approval_request", requestId, request, "approval", "Frozen approval requirement and exact request revision", revision);
    const steps = approval.steps.map(named);
    for (const step of steps) add("extra_approval_step_fact", text(step.record, "id"), step, "approval",
      `Recorded approval step ${text(step.record, "step_index")}: ${text(step.record, "actor_kind")}`);
    const outcome = approval.outcome === null ? undefined : named(approval.outcome);
    if (outcome) add("extra_approval_outcome", text(outcome.record, "id"), outcome, "approval", `Recorded request outcome: ${text(outcome.record, "kind")}`);
    const requirement = z.object({ version: z.literal("extra-approval-requirement.v1"), steps: z.array(z.object({
      index: z.number().int().nonnegative(), role: z.string(), kind: z.enum(["human", "contract_rule"]),
    })).min(1) }).safeParse(r.requirement);
    if (!requirement.success) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
    const allSteps = r.net_pence !== null && requirement.data.steps.length === steps.length && requirement.data.steps.every((required, i) => {
      const fact = steps[i]?.record;
      return required.index === i && fact?.step_index === i && fact.step_role === required.role &&
        fact.approved_hash === r.revision_hash && String(fact.approved_net_pence) === String(r.net_pence) &&
        fact.actor_kind === (required.kind === "contract_rule" ? "contract_rule" : required.role === "client_approver" ? "client_approver" : "member");
    });
    const status = outcome ? text(outcome.record, "kind") : "pending";
    if (status !== "approved" || !allSteps) omissions.push(`Approval not complete: request ${requestId} is ${status}; ${steps.length}/${requirement.data.steps.length} required steps recorded`);
  }
  // The price of the selected approval binding: the selected request's binding, or with no request the extra's latest binding. An ordinary binding
  // (a surveyor's PriceExtra/ReviseExtra) carries its pricing-contract-v2 basis row, its variation revision and any basis evidence; each is checked
  // against the binding's source hash, the basis's own stored hash and the request's frozen net before it is added.
  // A request submitted before any price has no binding (xa_submit leaves binding_id NULL): the pack then states the missing price, as before.
  const selectedRequest = approval ? JSON.parse(approval.request) as Record<string, unknown> : undefined;
  const requestBindingId = selectedRequest ? nullableText(selectedRequest, "binding_id") : undefined;
  const binding = requestBindingId === null ? undefined : await record(db, "extra_approval_revision_binding", bindingColumns, requestBindingId !== undefined
    ? "tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND id=$4"
    : "tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND logical_revision=(SELECT max(b.logical_revision) FROM app.extra_approval_revision_binding b WHERE b.tenant_id=$1 AND b.job_id=$2 AND b.variation_id=$3)",
    requestBindingId !== undefined ? [...values, requestBindingId] : values);
  if (requestBindingId && !binding) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
  if (binding && text(binding.record, "source_kind") === "ordinary") {
    const b = binding.record, bindingId = text(b, "id");
    const v2 = await record(db, "extra_pricing_basis", basisV2Columns, "tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND basis_version='extra-pricing-basis.v2' AND binding_id=$4", [...values, bindingId]);
    const revision = await record(db, "variation_revision", priceRevisionColumns, "tenant_id=$1 AND job_id=$2 AND variation_id=$3 AND id=$4", [...values, text(b, "variation_revision_id")]);
    if (!revision || text(revision.record, "content_hash") !== text(b, "source_hash") || (selectedRequest && text(selectedRequest, "revision_hash") !== text(b, "source_hash"))) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
    add("extra_approval_revision_binding", bindingId, binding, "approval", "Selected approval binding: the price the request approves", Number(b.logical_revision));
    add("variation_revision", text(revision.record, "id"), revision, "variation", "Priced variation revision bound to the selected binding", Number(revision.record.revision));
    if (!v2) omissions.push("Pricing basis not recorded: the selected price predates pricing contract v2");
    else {
      const p = v2.record;
      if (text(p, "basis_hash") !== basisV2Hash(p) || text(p, "revision_content_hash") !== text(b, "source_hash") || Number(p.revision) !== Number(b.logical_revision)
        || text(p, "net_pence") !== text(revision.record, "signed_delta_pence") || (selectedRequest && text(p, "net_pence") !== text(selectedRequest, "net_pence"))
        || text(p, "command_id") !== text(b, "command_id") || text(p, "actor_membership_id") !== text(b, "actor_membership_id")) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
      add("extra_pricing_basis", text(p, "id"), v2, "variation", text(p, "pricing_basis") === "server_sor"
        ? `Recorded ${text(p, "command_version")} rate-code basis: rate, quantities and tendered adjustment from the bound rate list`
        : `Recorded ${text(p, "command_version")} surveyor-quoted basis: method and note`, Number(p.revision));
      const evidenceId = nullableText(p, "basis_evidence_id");
      if (evidenceId !== null && evidenceId !== photoId && evidenceId !== confirmationId) {
        const object = await record(db, "evidence_object", evidenceColumns, `tenant_id=$1 AND job_id=$2 AND id=$3 AND kind='original'
          AND EXISTS(SELECT 1 FROM app.evidence_upload u WHERE (u.tenant_id,u.job_id,u.id)=(evidence_object.tenant_id,evidence_object.job_id,evidence_object.upload_id) AND u.state='verified' AND u.object_version_id=evidence_object.object_version_id)
          AND NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE (i.tenant_id,i.evidence_id)=(evidence_object.tenant_id,evidence_object.id))`, [tenant, input.jobId, evidenceId]);
        if (!object) throw new ExtraSourceError("EXTRA_SOURCE_INVALID");
        const e = object.record;
        // Another capture's resident confirmation is a document generated from that capture, not a stored object: its record is listed, without bytes.
        if (text(e, "evidence_type") === "resident_confirmation") add("evidence_object", evidenceId, object, "proof", "Pricing basis evidence: resident confirmation record of another capture; its document is not reproduced here");
        else {
          originalObjects.push({ sourceId: `evidence_object:${evidenceId}`, key: text(e, "object_key"), versionId: text(e, "object_version_id"), sha256: text(e, "sha256"), byteLength: Number(e.byte_length), contentType: text(e, "content_type") });
          add("evidence_object", evidenceId, object, "proof", "Pricing basis evidence: verified exact original version");
        }
      }
    }
  } else if (!sor) omissions.push("Confirmed price absent; no commercial approval authority");
  // Use exactly the already-selected request, including its earlier frozen requirements.
  // With no request, the projection still supplies visit bounds without inventing a work time.
  const requestId = approval ? text(JSON.parse(approval.request) as Record<string, unknown>, "id") : "00000000-0000-0000-0000-000000000000";
  const timing = await readExtraApprovalTiming(db, tenant, input.jobId, input.extraId, requestId);
  sources.push({ sourceId: `extra_approval_timing:${input.extraId}`, version: 2, kind: "approval",
    label: "Server-derived visit interval and approval timing; not exact extra work times", jobId: input.jobId,
    content: JSON.stringify({ version: "extra-pack-timing.v1", ...timing }) });
  return { jobId: input.jobId, extraId: input.extraId, sources, omissions, originalObjects };
}
