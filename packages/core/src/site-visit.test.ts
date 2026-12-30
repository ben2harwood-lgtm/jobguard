import { describe, expect, it } from "vitest";
import {
 startSiteVisitV1, completeSiteVisitV1, parseCompleteSiteVisit, siteVisitStartedV1, siteVisitCompletedV1, siteAssignedJobsV1, siteAssignedJobsV2, siteMyExtrasV1, siteOrderLinesV1,
 closeoutQuestionVersion, closeoutQuestionText, siteVisitErrorCodes, siteVisitFailureV1, SiteVisitError, siteVisitHttpStatus,
} from "./site-visit.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const start = { version: "start-site-visit.v1", commandId: id(1) };
const complete = { version: "complete-site-visit.v1", commandId: id(2), closeoutAnswer: "no" };
// ENT-3a's definition "Authority fields" plus the names this piece adds.
const authority = ["commandType", "actorMembershipId", "membershipId", "grantId", "tenantId", "requested_tenant_id", "role", "raisingRole", "origin", "kind", "jobTrack", "track", "serverRecordedAt", "time", "state", "raiserAssigned", "workOrderId", "workOrderRevisionId", "originHash", "environment", "provenance",
 "jobId", "visitId", "siteVisitId", "startedAt", "completedAt", "questionVersion"];
const head = { environment: "synthetic_demo", realExternalActions: 0 };
describe("site-visit.v1 boundaries", () => {
 it("[B17] start accepts exactly its minimal input", () => { expect(startSiteVisitV1.parse(start)).toEqual(start); });
 it.each(authority)("[B17] start refuses authority field %s", field => { expect(startSiteVisitV1.safeParse({ ...start, [field]: "tampered" }).success).toBe(false); });
 it("[B17] complete accepts exactly its minimal input for both answers", () => {
  expect(completeSiteVisitV1.parse(complete)).toEqual(complete);
  expect(completeSiteVisitV1.parse({ ...complete, closeoutAnswer: "yes" }).closeoutAnswer).toBe("yes");
 });
 it.each(authority)("[B17] complete refuses authority field %s", field => { expect(completeSiteVisitV1.safeParse({ ...complete, [field]: "tampered" }).success).toBe(false); });
 it("[B17] both commands enforce version and uuid", () => {
  for (const change of [{ version: "old" }, { commandId: "invalid" }]) { expect(startSiteVisitV1.safeParse({ ...start, ...change }).success).toBe(false); expect(completeSiteVisitV1.safeParse({ ...complete, ...change }).success).toBe(false); }
 });
 it("[B6] completing without an answer is refused by the schema", () => {
  const { closeoutAnswer: _removed, ...missing } = complete;
  for (const body of [missing, { ...complete, closeoutAnswer: null }, { ...complete, closeoutAnswer: "" }, { ...complete, closeoutAnswer: "maybe" }, { ...complete, closeoutAnswer: true }, { ...complete, closeoutAnswer: "Yes" }, { ...complete, closeoutAnswer: " yes" }]) expect(completeSiteVisitV1.safeParse(body).success).toBe(false);
 });
 it("[B6] a body valid apart from a missing or null answer is CLOSEOUT_ANSWER_REQUIRED; every other invalid body is INVALID_COMMAND", () => {
  const { closeoutAnswer: _removed, ...missing } = complete;
  expect(parseCompleteSiteVisit(missing)).toEqual({ ok: false, code: "CLOSEOUT_ANSWER_REQUIRED" });
  expect(parseCompleteSiteVisit({ ...complete, closeoutAnswer: null })).toEqual({ ok: false, code: "CLOSEOUT_ANSWER_REQUIRED" });
  for (const body of [{ ...missing, extra: 1 }, { ...missing, commandId: "invalid" }, { ...complete, closeoutAnswer: "" }, { ...complete, closeoutAnswer: "maybe" }, { ...complete, closeoutAnswer: true }, { ...complete, closeoutAnswer: "Yes" }, null, "text", [], undefined]) expect(parseCompleteSiteVisit(body)).toEqual({ ok: false, code: "INVALID_COMMAND" });
  expect(parseCompleteSiteVisit(complete)).toEqual({ ok: true, data: complete });
 });
 it("[B6] the close-out question is the plan's exact words and version", () => {
  expect(closeoutQuestionText).toBe("Did the resident ask for anything extra?"); expect(closeoutQuestionVersion).toBe("closeout-question.v1");
 });
 it("[B18] every code maps to its one status and error bodies carry version and code only", () => {
  const expected = { UNAUTHENTICATED: 401, MODE_FORBIDDEN: 403, ORIGIN_FORBIDDEN: 403, TRACK_FORBIDDEN: 403, VISIT_FORBIDDEN: 403, INVALID_COMMAND: 400, CLOSEOUT_ANSWER_REQUIRED: 400, NOT_FOUND: 404, JOB_NOT_LIVE: 409, IDEMPOTENCY_CONFLICT: 409, VISIT_ALREADY_OPEN: 422, VISIT_ALREADY_COMPLETED: 422, SITE_VISIT_UNAVAILABLE: 503 } as const;
  expect([...siteVisitErrorCodes].sort()).toEqual(Object.keys(expected).sort());
  for (const [code, status] of Object.entries(expected)) { const body = siteVisitFailureV1.parse({ version: "site-visit-error.v1", code }); expect(siteVisitHttpStatus(body.code)).toBe(status); expect(new SiteVisitError(body.code).message).toBe(code); }
  expect(siteVisitFailureV1.safeParse({ version: "site-visit-error.v1", code: "unknown" }).success).toBe(false);
  expect(siteVisitFailureV1.safeParse({ version: "site-visit-error.v1", code: "NOT_FOUND", detail: "text" }).success).toBe(false);
 });
 it("[B2] validates the synthetic results and refuses a changed environment, a real action or an extra key", () => {
  const started = { version: "site-visit-started.v1", ...head, jobId: id(3), visitId: id(4), startedAt: "2026-10-13T09:00:00.123Z" };
  const completed = { version: "site-visit-completed.v1", ...head, jobId: id(3), visitId: id(4), completedAt: "2026-10-13T09:30:00.123Z", closeoutAnswer: "yes" };
  expect(siteVisitStartedV1.parse(started)).toEqual(started); expect(siteVisitCompletedV1.parse(completed)).toEqual(completed);
  for (const change of [{ environment: "production_billing" }, { realExternalActions: 1 }, { price: 1 }]) { expect(siteVisitStartedV1.safeParse({ ...started, ...change }).success).toBe(false); expect(siteVisitCompletedV1.safeParse({ ...completed, ...change }).success).toBe(false); }
  expect(siteVisitCompletedV1.safeParse({ ...completed, closeoutAnswer: "maybe" }).success).toBe(false);
 });
 it("carries only the saved visit identity and yes/no answer while keeping read fields strict", () => {
  const job = { jobId: id(5), workOrderId: id(6), reference: "WO-1", priority: "urgent", issuedOn: "2026-10-08", dueOn: null, openVisitId: null };
  const read = (lastCompletedVisit: unknown) => ({ version: "site-assigned-jobs.v1", ...head, jobs: [{ ...job, lastCompletedVisit }], truncated: false });
  for (const closeoutAnswer of ["yes", "no"]) {
   const saved = { visitId: id(8), closeoutAnswer };
   expect(siteAssignedJobsV1.parse(read(saved))).toEqual(read(saved));
   for (const field of ["price", "resident", "address", "tenantId", "membershipId"]) expect(siteAssignedJobsV1.safeParse(read({ ...saved, [field]: "secret" })).success).toBe(false);
  }
  expect(siteAssignedJobsV1.parse(read(null))).toEqual(read(null));
  for (const saved of [{ visitId: "invalid", closeoutAnswer: "yes" }, { visitId: id(8), closeoutAnswer: "maybe" }, { visitId: id(8) }, { closeoutAnswer: "no" }]) expect(siteAssignedJobsV1.safeParse(read(saved)).success).toBe(false);
  expect(siteAssignedJobsV1.safeParse({ ...read(null), unexpected: true }).success).toBe(false);
 });
 it("[DB-E16] v2 adds the place and the ordered work, and still no money, resident or contact key", () => {
  const job = { jobId: id(5), workOrderId: id(6), reference: "WO-1", priority: "urgent", issuedOn: "2026-10-08", dueOn: null, openVisitId: null, lastCompletedVisit: null,
   place: { lines: ["Flat 2", "1 Fictional Street"], town: "Fictional Town", postcode: "ZZ1 1ZZ" }, orderedWork: [{ description: "Repair internal door", quantity: "1", unit: "each" }], orderedWorkCount: 3 };
  const read = (fields: object) => ({ version: "site-assigned-jobs.v2", ...head, jobs: [{ ...job, ...fields }], truncated: false });
  expect(siteAssignedJobsV2.parse(read({}))).toEqual(read({}));
  expect(siteAssignedJobsV2.safeParse(read({ place: null, orderedWork: [], orderedWorkCount: 0 })).success).toBe(true);
  expect(siteAssignedJobsV2.safeParse(read({ orderedWorkCount: 0 })).success).toBe(false);
  for (const key of ["ratePence", "netPence", "pence", "resident", "contact", "uprn"]) {
   expect(siteAssignedJobsV2.safeParse(read({ [key]: 1 })).success).toBe(false);
   expect(siteAssignedJobsV2.safeParse(read({ place: { ...job.place, [key]: "1" } })).success).toBe(false);
   expect(siteAssignedJobsV2.safeParse(read({ orderedWork: [{ ...job.orderedWork[0], [key]: 1 }] })).success).toBe(false);
  }
  // Installed phones parse v1 strictly, so v1 must keep refusing the new fields.
  expect(siteAssignedJobsV1.safeParse({ ...read({}), version: "site-assigned-jobs.v1" }).success).toBe(false);
 });
 it("[DB-E16] only a rejected extra carries a reason", () => {
  const extra = { extraId: id(5), jobId: id(6), orderReference: "WO-1", description: "Fictional", state: "rejected", hasPhoto: true, residentConfirmed: true, quotedPence: null, outcome: "rejected", rejectionReason: "price_too_high" };
  const read = (fields: object) => siteMyExtrasV1.safeParse({ version: "site-my-extras.v1", ...head, canRecordProceed: true, truncated: false, extras: [{ ...extra, ...fields }] }).success;
  expect([read({}), read({ rejectionReason: null }), read({ outcome: "approved" }), read({ note: "No more than £300" })]).toEqual([true, true, false, false]);
 });
 it("[B15] the read results carry no money, resident or address key", () => {
  const job = { jobId: id(5), workOrderId: id(6), reference: "WO-1", priority: "urgent", issuedOn: "2026-10-08", dueOn: null, openVisitId: null };
  const jobs = { version: "site-assigned-jobs.v1", ...head, jobs: [job], truncated: false };
  const lines = { version: "site-order-lines.v1", ...head, jobId: id(5), workOrderId: id(6), revision: 2, lines: [{ position: 0, scopeItemId: id(7), clientLineReference: "L1", sorCode: "REPAIR-DOOR", description: "Repair internal door", unit: "each", quantity: "1" }] };
  expect(siteAssignedJobsV1.parse(jobs)).toEqual(jobs); expect(siteOrderLinesV1.parse(lines)).toEqual(lines);
  for (const key of ["ratePence", "netPence", "rate", "net", "resident", "contact", "address", "pence"]) {
   expect(siteAssignedJobsV1.safeParse({ ...jobs, jobs: [{ ...job, [key]: 1 }] }).success).toBe(false);
   expect(siteOrderLinesV1.safeParse({ ...lines, lines: [{ ...lines.lines[0], [key]: 1 }] }).success).toBe(false);
  }
  expect(siteAssignedJobsV1.safeParse({ ...jobs, jobs: [{ ...job, priority: "weekly" }] }).success).toBe(false);
  expect(siteAssignedJobsV1.safeParse({ ...jobs, jobs: [{ ...job, openVisitId: id(8), dueOn: "2026-10-22" }], truncated: true }).success).toBe(true);
 });
});
