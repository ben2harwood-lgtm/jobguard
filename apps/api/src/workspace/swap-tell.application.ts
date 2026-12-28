import { v2FeatureMode } from "@jobguard/core";
import { PracticeAccessError, SwapTellRepository, WorkPlanError, type SwapTellReceipt } from "@jobguard/db";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { afternoonCheckSwapV1, type AfternoonCheckApplication } from "./afternoon-check.application.js";
import { PracticeAccess } from "../practice-access.js";

export { SwapTellError, type SwapTellOutcome, type SwapTellReceipt } from "@jobguard/db";

/** The afternoon check's swap, plus the builder's command id: the replay identity for the whole apply and tell. */
export const swapTellV1 = afternoonCheckSwapV1.omit({ version: true }).extend({
  version: z.literal("v2-swap-tell.v1"), commandId: z.uuid().transform(value => value.toLowerCase()),
});
export type SwapTellCommand = z.input<typeof swapTellV1>;

const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`
  : JSON.stringify(value);

/**
 * V2-E6, V2 only: apply the afternoon check's proposed swap and tell the people it affects. Only a plan editor can.
 * The swap is checked exactly as E4 checks it; then the edits, each affected trade's crew brief and one access
 * question to the customer commit together. The same command again returns what it did the first time.
 */
export class SwapTellApplication {
  private readonly access: PracticeAccess;
  private readonly swaps: SwapTellRepository;

  // The mode is read from the environment; a test may pass its own reader to prove the pilot branch on a rehearsal stack.
  constructor(pool: Pool, private readonly check: AfternoonCheckApplication, private readonly sessionId?: string,
    private readonly mode: () => ReturnType<typeof v2FeatureMode> = () => v2FeatureMode(process.env)) {
    this.access = new PracticeAccess(pool, sessionId);
    this.swaps = new SwapTellRepository(pool);
  }

  async apply(jobId: string, input: SwapTellCommand, now: Date = new Date()): Promise<SwapTellReceipt> {
    // CW-46 run area: rehearsal and the V2 pilot. In the pilot the swap still applies, but nobody is told: sending is
    // switched off there, decided here before anything is written (planner, 21 Dec).
    const mode = this.mode();
    if (mode === null) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.job(jobId);
    const parsed = swapTellV1.safeParse(input);
    if (!parsed.success) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const { commandId, version: _version, ...swap } = parsed.data;
    const digest = createHash("sha256").update(canonical({ jobId: jobId.toLowerCase(), command: parsed.data })).digest("hex");
    // A replay can't be checked against the plan again (the plan moved): it returns the stored outcome.
    const replayed = await this.swaps.replay(context, jobId, this.sessionId, commandId, digest);
    if (replayed) return replayed;

    try {
      const { plan, swap: proposal, edits } = await this.check.proposeSwap(jobId,
        { version: "v2-afternoon-check-swap.v1", ...swap }, now);
      const task = (scopeItemId: string, key: string) => plan.tasks.find(entry => entry.scopeItemId === scopeItemId && entry.key === key);
      const moved = task(swap.scopeItemId, swap.taskKey);
      const brought = task(proposal.withScopeItemId, proposal.withTaskKey);
      if (!moved || !brought) throw new WorkPlanError("WORK_PLAN_VERSION_CONFLICT");
      return await this.swaps.apply(context, jobId, this.sessionId, {
        commandId, digest, quoteRevisionId: plan.quoteRevisionId, planVersion: swap.planVersion, edits,
        trades: [...new Set([moved.trade, brought.trade])],
        broughtForward: { scopeItemId: brought.scopeItemId, taskKey: brought.key, title: brought.title, date: proposal.toDate },
        tell: mode === "rehearsal",
      });
    } catch (error) {
      // The same command racing itself: the other request may have applied this swap between our replay read and the
      // check. Its record, read again, is the answer; without one the refusal stands.
      if (!(error instanceof WorkPlanError)) throw error;
      const applied = await this.swaps.replay(context, jobId, this.sessionId, commandId, digest);
      if (applied) return applied;
      throw error;
    }
  }
}
