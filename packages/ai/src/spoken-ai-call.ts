/**
 * The model call contract SQ-AIREAD (spoken-ai-read.ts) is given by its caller. The names come from Q131's AI
 * cross-check, which was removed on 20 Dec 2026 (Q-01: it stayed off under the no-API rule); the shared daily spend
 * counter it introduced (V2 migration 2221) is kept and used by SQ-AIREAD.
 */

/** What a finished model call returns: its answer and, when the provider reported usage, what it cost. */
export type CrossCheckReply = { answer: unknown; costMicroUsd: number | null };
/** Thrown by a model call that failed after the provider may have billed it. */
export class CrossCheckCallError extends Error {
  constructor(readonly costMicroUsd: number | null) { super("SQ_XCHK_CALL_FAILED"); }
}
/** The model call, supplied by the caller. It must refuse when it cannot run. */
export type CrossCheckModel = {
  /** The most this prompt can cost (input at its byte length, output at the token limit). */
  worstCostMicroUsd: (prompt: { system: string; user: string }) => number;
  call: (prompt: { system: string; user: string }, signal: AbortSignal) => Promise<CrossCheckReply>;
};

export type CrossCheckSwitch = {
  enabled: boolean;
  tenantId: string;
  practiceTenantId: string;
  environment: string | undefined;
  /** Reserves the worst-case cost against the shared daily cap before the call; null means no room. */
  reserve: (worstMicroUsd: number) => Promise<string | null>;
  /** Replaces the reservation with what the call really cost (the worst case when that is unknown). */
  settle: (reservation: string, worstMicroUsd: number, actualMicroUsd: number) => Promise<void>;
  timeoutMs: number;
};
