import { z } from "zod";
import { sha256 } from "./evidence-pack.js";
import { logSiteExtraV1 } from "./site-extra.js";
const uuid = z.guid({ error: "Invalid uuid" });
const lowerHash = z.string().regex(/^[0-9a-f]{64}$/u);
const canonicalId = (value: string): string => { if (!uuid.safeParse(value).success) throw new RangeError("invalid id"); return value.toLowerCase(); };
/** UTF-8 byte-length framing, as merged `extraOriginHashV1` uses: NULL = N; text = S<byteLength>:<text>; */
const encode = (value: string | null): string => value === null ? "N;" : `S${new TextEncoder().encode(value).length}:${value};`;

export const siteExtraContentFormatV1 = "site-extra-content.v1" as const;
export const residentConfirmationHeaderV1 = "jobguard-resident-confirmation.v1" as const;
export const residentConfirmationObjectVersion = "resident-confirmation.v1" as const;
export const residentConfirmationStatementV1 = "confirmed on the operative's device; identity not verified" as const;
export const residentConfirmationContentType = "text/plain; charset=utf-8" as const;
export const residentConfirmationEvidenceType = "resident_confirmation" as const;
export const sitePhotoEvidenceType = "site_photo" as const;

/** Content hash, format `site-extra-content.v1`: the job, the description, the note and the photo's SHA-256, taken exactly as stored. */
export function siteExtraContentSha256V1(input: { jobId: string; description: string; note: string; photoSha256: string | null }): string {
 if (input.photoSha256 !== null && !lowerHash.safeParse(input.photoSha256).success) throw new RangeError("invalid photo hash");
 return sha256(`${siteExtraContentFormatV1}\n${encode(canonicalId(input.jobId))}${encode(input.description)}${encode(input.note)}${encode(input.photoSha256)}`);
}

/** The server-written confirmation document, format `resident-confirmation.v1`: seven lines, each ended by one LF. Nothing about the resident. */
export function residentConfirmationDocumentV1(input: { tenantId: string; jobId: string; confirmationId: string; contentSha256: string }): string {
 if (!lowerHash.safeParse(input.contentSha256).success) throw new RangeError("invalid content hash");
 return [
  residentConfirmationHeaderV1,
  `tenant:${canonicalId(input.tenantId)}`,
  `job:${canonicalId(input.jobId)}`,
  `confirmation:${canonicalId(input.confirmationId)}`,
  `content-format:${siteExtraContentFormatV1}`,
  `content-sha256:${input.contentSha256}`,
  `statement:${residentConfirmationStatementV1}`,
 ].map(line => `${line}\n`).join("");
}

/** v3 is a separate, strictly additive extension of v1 (not a step in a sequence): v1's fields keep their meaning. It carries only a photo id and the hash the screen showed. */
export const logSiteExtraV3 = z.object({
 version: z.literal("log-site-extra.v3"), commandId: uuid, note: logSiteExtraV1.shape.note, description: logSiteExtraV1.shape.description,
 photoEvidenceId: uuid.optional(), residentConfirmation: z.object({ shownContentSha256: lowerHash }).strict().optional(),
}).strict();
export type LogSiteExtraV3 = z.infer<typeof logSiteExtraV3>;
export const siteExtraLoggedV3 = z.object({
 version: z.literal("site-extra-logged.v3"), environment: z.literal("synthetic_demo"), realExternalActions: z.literal(0), jobId: uuid, extraId: uuid, state: z.literal("logged"),
 evidence: z.object({ photoEvidenceId: uuid.nullable(), residentConfirmationEvidenceId: uuid.nullable(), contentFormat: z.literal(siteExtraContentFormatV1), contentSha256: lowerHash }).strict(),
}).strict();
export type SiteExtraLoggedV3 = z.infer<typeof siteExtraLoggedV3>;

/** Free-text status is an operative statement, separate from pricing and visit timing. */
export const logSiteExtraV4 = logSiteExtraV3.extend({
 version: z.literal("log-site-extra.v4"), workStatus: z.enum(["not_started", "under_way", "finished"]),
}).strict();
export type LogSiteExtraV4 = z.infer<typeof logSiteExtraV4>;
export const siteExtraLoggedV4 = siteExtraLoggedV3.extend({ version: z.literal("site-extra-logged.v4") }).strict();

/** C4c (plan #1290): a practice photo for the contractor site screen of any synthetic company, under the contractor practice
 * session. Same text rules as the log bodies, so the returned shown hash is the one the log recomputes. */
export const sitePhotoRequestV1 = z.object({
 version: z.literal("site-photo-request.v1"), jobId: uuid, description: logSiteExtraV1.shape.description, note: logSiteExtraV1.shape.note,
}).strict();
export type SitePhotoRequestV1 = z.infer<typeof sitePhotoRequestV1>;
/** Same fields as the Northside demo's `northside-photo.v1`, under its own name so the two never mix. */
export const sitePhotoV1 = z.object({
 version: z.literal("site-photo.v1"), environment: z.literal("synthetic_demo"), realExternalActions: z.literal(0),
 photoEvidenceId: uuid, photoSha256: lowerHash, shownContentSha256: lowerHash,
}).strict();
export type SitePhotoV1 = z.infer<typeof sitePhotoV1>;
