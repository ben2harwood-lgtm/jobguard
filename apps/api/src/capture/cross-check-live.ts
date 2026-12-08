import { CrossCheckCallError, runCrossCheck, type CrossCheckModel } from "@jobguard/ai";
import type { JobRecordProposal } from "@jobguard/core";
import { DEMO_TENANT_ID } from "@jobguard/db";

/**
 * SQ-XCHK (Q131) live wiring. OFF unless JOBGUARD_SQ_XCHK=on AND a key is set in
 * JOBGUARD_SQ_XCHK_KEY AND JOBGUARD_ENV=synthetic_demo AND the tenant is the practice tenant.
 * Ben's own go is needed before anyone sets the switch (packet SQ-XCHK).
 * The model sees only the cleaned note and the saved rows' words; nothing else leaves the catcher.
 */
export const SQ_XCHK_MODEL = "claude-sonnet-5-5" as const;
export const SQ_XCHK_MAX_TOKENS = 4_000;
/** Sonnet 5.5 list prices in micro-US-dollars per token ($2 in, $10 out per million). */
const INPUT_MICRO_PER_TOKEN = 2;
const OUTPUT_MICRO_PER_TOKEN = 10;
/** Request framing (role, field names) on top of the prompt text, counted generously. */
const FRAMING_TOKENS = 200;
const DEFAULT_DAILY_CAP_PENCE = 50;
/** The cap is set in pence and counted as 1p = $0.01, which over-counts US-dollar spend (a safe direction). */
const MICRO_PER_PENCE = 10_000;

export function dailyCapMicroUsd(raw = process.env.JOBGUARD_SQ_XCHK_DAILY_CAP_PENCE): number {
  if (raw === undefined) return DEFAULT_DAILY_CAP_PENCE * MICRO_PER_PENCE;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n * MICRO_PER_PENCE : 0;
}

/** The most a prompt can cost: a token is never shorter than one UTF-8 byte, and output stops at max_tokens. */
export function worstCostMicroUsd(prompt: { system: string; user: string }): number {
  const inputTokens = Buffer.byteLength(prompt.system) + Buffer.byteLength(prompt.user) + FRAMING_TOKENS;
  return inputTokens * INPUT_MICRO_PER_TOKEN + SQ_XCHK_MAX_TOKENS * OUTPUT_MICRO_PER_TOKEN;
}

type Usage = { input_tokens?: unknown; output_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown };
/** What the provider says the call cost, or null when it did not say (the caller then counts the worst case). */
export function usageCostMicroUsd(usage: Usage | undefined): number | null {
  if (!usage) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const input = n(usage.input_tokens), output = n(usage.output_tokens);
  if (input === null || output === null) return null;
  // Cache writes cost more than plain input; count every cached token at the write price (1.25x), rounding up.
  const cached = (n(usage.cache_creation_input_tokens) ?? 0) + (n(usage.cache_read_input_tokens) ?? 0);
  return input * INPUT_MICRO_PER_TOKEN + Math.ceil(cached * INPUT_MICRO_PER_TOKEN * 1.25) + output * OUTPUT_MICRO_PER_TOKEN;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function anthropicCrossCheckModel(key: string, transport: Fetch = fetch): CrossCheckModel {
  return {
    worstCostMicroUsd,
    async call(prompt, signal) {
      const response = await transport("https://api.anthropic.com/v1/messages", {
        method: "POST", redirect: "error", signal,
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        // Thinking off (Sonnet 5.5's lowest setting) so the whole output budget goes to the answer.
        body: JSON.stringify({
          model: SQ_XCHK_MODEL, max_tokens: SQ_XCHK_MAX_TOKENS,
          thinking: { type: "between_tools" }, output_config: { effort: "low" },
          system: prompt.system, messages: [{ role: "user", content: prompt.user }],
        }),
      });
      const body = await response.json().catch(() => null) as { stop_reason?: string; usage?: Usage; content?: { type: string; text?: string }[] } | null;
      const cost = usageCostMicroUsd(body?.usage);
      // An error status carries no usage and is not billed; anything else without usage counts the worst case.
      if (!response.ok) throw new CrossCheckCallError(cost ?? 0);
      if (!body || body.stop_reason !== "end_turn") throw new CrossCheckCallError(cost);
      const text = body.content?.find(block => block.type === "text")?.text ?? "";
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start < 0 || end <= start) throw new CrossCheckCallError(cost);
      try { return { answer: JSON.parse(text.slice(start, end + 1)) as unknown, costMicroUsd: cost }; }
      catch { throw new CrossCheckCallError(cost); }
    },
  };
}

export type SpendLedger = {
  reserve(worstMicro: number, capMicro: number): Promise<string | null>;
  settle(day: string, worstMicro: number, actualMicro: number): Promise<void>;
};

/** The reader's proposal, or the same with some prices opened. Never throws. */
export async function crossCheckCapture(proposal: JobRecordProposal, transcript: string, tenantId: string, ledger: () => SpendLedger, transport?: Fetch): Promise<JobRecordProposal> {
  try {
    const enabled = process.env.JOBGUARD_SQ_XCHK === "on";
    const key = process.env.JOBGUARD_SQ_XCHK_KEY;
    const model = enabled && key ? anthropicCrossCheckModel(key, transport) : null;
    const cap = dailyCapMicroUsd();
    const outcome = await runCrossCheck(proposal, transcript, model, {
      enabled, tenantId, practiceTenantId: DEMO_TENANT_ID, environment: process.env.JOBGUARD_ENV,
      // The shared counter (V2 migration 2214) holds the cap across every process that runs capture.
      reserve: worst => ledger().reserve(worst, cap),
      settle: (day, worst, actual) => ledger().settle(day, worst, actual),
      timeoutMs: 30_000,
    });
    return outcome.proposal;
  } catch {
    return proposal;
  }
}
