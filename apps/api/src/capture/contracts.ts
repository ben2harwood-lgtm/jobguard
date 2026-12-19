import { z } from "zod";
import { deepgramTranscriptSourceV1, jobStatuses, proposalReviewV1 } from "@jobguard/core";
const uuid=z.guid({ error: "Invalid uuid" });
export const captureJobStatusV1=z.enum(jobStatuses);
export const captureSourceResponseV1=z.union([
  z.object({text:z.string(),version:z.literal(1),kind:z.enum(["text","browser_local_transcript"]),acquisition:z.record(z.string(),z.unknown()).nullable(),audioByteLength:z.literal(0)}),
  deepgramTranscriptSourceV1.extend({version:z.literal(1),audioByteLength:z.literal(46)}),
]);
export const captureWorkspaceResponseV1=z.object({version:z.literal(1),environment:z.literal("synthetic_demo"),captureId:uuid,jobId:uuid,proposalId:uuid,reviewId:uuid,source:captureSourceResponseV1,proposal:z.object({title:z.string(),lines:z.array(z.object({id:uuid,scopeItemId:uuid,description:z.object({value:z.string()}),quantity:z.object({value:z.string().nullable()}),unit:z.object({value:z.string().nullable()}),unitPricePence:z.object({value:z.number().int().nullable()}),room:z.string(),category:z.string(),/* V2-SQ-D: true when Complete Works placed the row in its room, so the builder checks it. */roomInferred:z.boolean().optional(),sourceExcerpt:z.string()})),questions:z.array(z.object({scopeItemId:uuid.optional(),question:z.object({value:z.string()})})),/* V2-SQ-D: prices said for a room or the whole job, typed, with the cited words. Never spread onto rows; offered, never applied. */roomPrices:z.array(z.object({room:z.string(),pence:z.number().int().nonnegative(),words:z.string()})).optional(),wholeJobPrice:z.object({pence:z.number().int().nonnegative(),words:z.string()}).nullable().optional()}),review:proposalReviewV1.nullable(),status:captureJobStatusV1});
export type CaptureWorkspaceResponse=z.infer<typeof captureWorkspaceResponseV1>;
export const reviewSaveCommandV1=z.object({contractVersion:z.literal("proposal_review_command_v1"),expectedRevision:z.number().int().nonnegative(),review:proposalReviewV1});
export const reviewConfirmCommandV1=z.object({contractVersion:z.literal("proposal_review_confirm_v1"),commandId:uuid,expectedRevision:z.number().int().positive()});
export const discardDraftCommandV1 = z.strictObject({
  contractVersion: z.literal("draft_discard_v1"),
  commandId: uuid,
  expectedRevision: z.number().int().min(0).max(2147483647),
});
