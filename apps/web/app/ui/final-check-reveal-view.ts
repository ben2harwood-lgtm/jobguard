import { z } from "zod";
import { FINAL_CHECK_EMPTY_TEXT, FINAL_CHECK_RUNNING_TEXT, MAX_MONEY_PENCE } from "@jobguard/core";

const uuid = z.string().uuid();
const evidence = z.object({ id: uuid, receivedAt: z.string(), source: z.string().nullable().optional(), evidenceAfterLock: z.boolean().optional() }).passthrough();
const item = z.object({
 signalId: uuid, signalRevision: z.number().int().nonnegative(), description: z.string(), evidence: z.array(evidence).nullable(),
 comparisons: z.object({ lockedLineIds: z.array(uuid), baselineItemIds: z.array(uuid) }).passthrough(),
 disposition: z.string().nullable(), answer: z.string().nullable(),
 variationId: uuid.nullable().optional(),
 estimatedValuePence: z.number().int().safe().nonnegative().max(MAX_MONEY_PENCE).nullable().optional(),
}).passthrough();
const postLockItem = z.object({ signalId: uuid, description: z.string(), evidence: z.array(evidence).nullable() }).passthrough();
const lockedLine = z.object({ id: uuid, kind: z.enum(["baseline", "variation"]), scopeItemId: uuid, description: z.string() }).strict();
export const finalCheckReadV1 = z.object({
 state: z.enum(["unlocked", "pending", "failed", "completed"]), lockId: uuid.optional(), runId: uuid.optional(),
 items: z.array(item), postLockItems: z.array(postLockItem).optional(), lockedLines: z.array(lockedLine).optional(), message: z.string().nullable().optional(),
 // PILOT-PROOF: saved with the run; how many proof files the builder added that the check could not read.
 notRead: z.number().int().nonnegative().optional(),
 notReadUnknown: z.literal(true).optional(),
}).passthrough();
export type FinalCheckRead = z.infer<typeof finalCheckReadV1>;
export type RevealItem = z.infer<typeof item>;
export type LockedLine = z.infer<typeof lockedLine>;
export type RevealAnswer = "already_included" | "in_original_scope" | "not_completed" | "not_chargeable" | "wrong_job_or_evidence";

export const answerLabels: Readonly<Record<RevealAnswer, string>> = {
 already_included: "Already included", in_original_scope: "In the original quote", not_completed: "Not done",
 not_chargeable: "Not chargeable", wrong_job_or_evidence: "Wrong job or evidence",
};
export const dispositionLabels: Readonly<Record<string, string>> = {
 already_included: "Already included in a locked line", in_original_scope: "Part of the original quote",
 not_completed: "Not done", not_chargeable: "Not chargeable", wrong_job_or_evidence: "Wrong job or evidence",
 attribution_disputed: "Disputed: paused with no fee until an independent review exists",
 confirmed_extra: "Yes, extra work: added to your extras as a draft. Price and approve it there; nothing is charged until your customer approves",
};

/** PILOT-PROOF: a finished check that couldn't read a proof file the builder added never says it found nothing. */
export const FINAL_CHECK_NOT_READ_TEXT = "Complete Works' final check didn't find anything missing in what it could read, but it couldn't read the proof photo added to this job. Check your notes, messages and that photo before you send the bill.";

/** Outside review A7.4: a finished check that couldn't confirm it read every file never says it found nothing. */
export const FINAL_CHECK_NOT_SURE_TEXT = "Complete Works' final check didn't find anything missing in what it could read, but it couldn't confirm it read every file. Check your notes, messages and photos before you send the bill.";

/** Screen state only; every answer is checked again by the server. */
export function revealStatus(read: FinalCheckRead): string {
 if (read.state === "unlocked") return "Complete Works' final check runs after you complete the final account.";
 if (read.state === "pending") return FINAL_CHECK_RUNNING_TEXT;
 if (read.state === "failed") return "The final check could not finish, so nothing is shown and this job's bill stays locked.";
 if (read.items.length === 0 && (read.notRead ?? 0) > 0) return FINAL_CHECK_NOT_READ_TEXT;
 if (read.items.length === 0 && read.notReadUnknown) return FINAL_CHECK_NOT_SURE_TEXT;
 return read.items.length === 0 ? FINAL_CHECK_EMPTY_TEXT : `Complete Works' final check found ${read.items.length === 1 ? "1 thing" : `${read.items.length} things`} that may be missing from your bill.`;
}

/** "Already included" may point at any locked line; "in the original quote" names a baseline scope item. */
export function referenceChoices(answer: RevealAnswer, lines: readonly LockedLine[]): { value: string; label: string }[] {
 if (answer === "already_included") return lines.map(line => ({ value: line.id, label: line.description }));
 if (answer === "in_original_scope") return lines.filter(line => line.kind === "baseline").map(line => ({ value: line.scopeItemId, label: line.description }));
 return [];
}

export function dispositionCommand(read: FinalCheckRead, revealed: RevealItem, answer: RevealAnswer, referenceId: string | null, commandId: string) {
 return { version: "final-check.disposition.v1" as const, commandId, lockId: read.lockId!, runId: read.runId!, signalId: revealed.signalId,
  expectedSignalRevision: revealed.signalRevision, answer, referenceId: answer === "already_included" || answer === "in_original_scope" ? referenceId : null };
}

export function catchCommand(read: FinalCheckRead, revealed: RevealItem, commandId: string) {
 return { version: "final-check.catch.v1" as const, commandId, lockId: read.lockId!, runId: read.runId!, signalId: revealed.signalId, expectedSignalRevision: revealed.signalRevision };
}

/** Job-scoped invalidation only. Consumers reread their own authorised endpoints. */
export const FINAL_CHECK_CHANGED_EVENT = "jobguard:final-check-changed";
/** CW-12 found-money words shown above the versioned Final Check terms. Ben signs these words; the terms text,
 * its version and the fee maths are unchanged. */
export const FOUND_MONEY_TITLE = "Final Check: money you might be missing";
export const FOUND_MONEY_LEAD = "We look for work you did and didn't bill. You pay only if it's recovered.";
/** Today's line for a finished check with items still to answer. Counts only; nothing about what was found. */
export const foundOnToday = (open: number) => `Final Check found ${open === 1 ? "1 thing" : `${open} things`} that may be missing from your bill. Answer ${open === 1 ? "it" : "them"} before you send the bill.`;

/** Only an authorised completed reveal may associate a proposal with a saved draft. */
export function catchPriceProposals(read: FinalCheckRead): Map<string, number | null> {
 const proposals = new Map<string, number | null>();
 if (read.state !== "completed") return proposals;
 for (const item of read.items) {
  if (item.disposition === "confirmed_extra" && item.variationId) proposals.set(item.variationId, item.estimatedValuePence ?? null);
 }
 return proposals;
}
