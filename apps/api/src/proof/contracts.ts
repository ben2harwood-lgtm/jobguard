import{z}from"zod";const uuid=z.guid({ error: "Invalid uuid" });
export const proofQueryV1=z.object({jobId:uuid}).strict();
const proofCommand=<F extends readonly [string,...string[]]>(fixtures:F)=>z.discriminatedUnion("action",[
 z.object({version:z.literal("practice-proof-command.v1"),action:z.literal("answer_statement"),commandId:uuid,includesElectricalWork:z.boolean()}).strict(),
 z.object({version:z.literal("practice-proof-command.v1"),action:z.literal("select_generated"),commandId:uuid,scopeItemId:uuid,fixture:z.enum(fixtures)}).strict(),
 z.object({version:z.literal("practice-proof-command.v1"),action:z.literal("finalize"),commandId:uuid,uploadId:uuid,objectVersionId:z.string().min(1).max(120)}).strict(),
 z.object({version:z.literal("practice-proof-command.v1"),action:z.literal("complete"),commandId:uuid,evidenceId:uuid,scopeItemId:uuid}).strict(),
 z.object({version:z.literal("practice-proof-command.v1"),action:z.literal("invalidate"),commandId:uuid,evidenceId:uuid,reasonCode:z.enum(["object_revoked","verification_invalid","wrong_subject"])}).strict()
]);
// Main files an upload under the stage's required type, so it keeps its two photo fixtures only (#1386 review).
export const proofCommandV1=proofCommand(["completion-photo","j3-drainage-photo"] as const);
// H1 PR-03: V2 files each upload under what its original really is, so it can also offer the generated certificate.
export const v2ProofCommandV1=proofCommand(["completion-photo","j3-drainage-photo","electrical-certificate"] as const);
