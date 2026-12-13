import { CrossCheckCallError, runAiRead, type CrossCheckModel } from "@jobguard/ai";
import type { JobRecordProposal } from "@jobguard/core";
import { DEMO_TENANT_ID } from "@jobguard/db";
import type { SpendLedger } from "./cross-check-live.js";

/**
 * SQ-AIREAD live wiring (Ben, 13 Dec: "Yes, build it behind a switch"). OFF unless JOBGUARD_SQ_AIREAD=on AND a key
 * is set in JOBGUARD_SQ_AIREAD_KEY AND JOBGUARD_ENV=synthetic_demo AND the tenant is the practice tenant.
 * A small model fills a fixed line shape from the note; code then keeps a price only when the note's own words read
 * as exactly that figure (packages/ai spoken-ai-read.ts). Any failure keeps the rules reader's proposal.
 * The model sees only the cleaned note. Spend is booked on the same shared daily counter as SQ-XCHK (migration 2221).
 */
export const SQ_AIREAD_MODEL = "claude-haiku-5-5" as const;
export const SQ_AIREAD_MAX_TOKENS = 8_000;
/** Haiku 5.5 list prices in micro-US-dollars per token: $0.10 in, $0.50 out per million ($0.50/$2.50 past 100K input tokens). */
const INPUT_MICRO = 0.1, OUTPUT_MICRO = 0.5, LONG_INPUT_TOKENS = 100_000, LONG_FACTOR = 5;
const FRAMING_TOKENS = 200;
const DEFAULT_DAILY_CAP_PENCE = 20;
const MICRO_PER_PENCE = 10_000;

export function aiReadDailyCapMicroUsd(raw = process.env.JOBGUARD_SQ_AIREAD_DAILY_CAP_PENCE): number {
  if (raw === undefined) return DEFAULT_DAILY_CAP_PENCE * MICRO_PER_PENCE;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n * MICRO_PER_PENCE : 0;
}

/** Long prompts are counted at five times the base price, Haiku's long-context rate. */
function cost(inputTokens: number, outputTokens: number): number {
  const factor = inputTokens > LONG_INPUT_TOKENS ? LONG_FACTOR : 1;
  return Math.ceil((inputTokens * INPUT_MICRO + outputTokens * OUTPUT_MICRO) * factor);
}

/** The most a prompt can cost: a token is never shorter than one UTF-8 byte, and output stops at max_tokens. */
export function aiReadWorstCostMicroUsd(prompt: { system: string; user: string }): number {
  return cost(Buffer.byteLength(prompt.system) + Buffer.byteLength(prompt.user) + FRAMING_TOKENS, SQ_AIREAD_MAX_TOKENS);
}

type Usage = { input_tokens?: unknown; output_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown };
/** What the provider says the call cost, or null when it did not say (the caller then counts the worst case). */
export function aiReadUsageCostMicroUsd(usage: Usage | undefined): number | null {
  if (!usage) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const input = n(usage.input_tokens), output = n(usage.output_tokens);
  if (input === null || output === null) return null;
  // Cached tokens are counted at the cache-write price (1.25x input), rounding up.
  const cached = (n(usage.cache_creation_input_tokens) ?? 0) + (n(usage.cache_read_input_tokens) ?? 0);
  return cost(input + Math.ceil(cached * 1.25), output);
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function anthropicAiReadModel(key: string, transport: Fetch = fetch): CrossCheckModel {
  return {
    worstCostMicroUsd: aiReadWorstCostMicroUsd,
    async call(prompt, signal) {
      const response = await transport("https://api.anthropic.com/v1/messages", {
        method: "POST", redirect: "error", signal,
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        // Thinking off (allowed on Haiku 5.5 at effort high or below) so the whole output budget goes to the lines.
        body: JSON.stringify({
          model: SQ_AIREAD_MODEL, max_tokens: SQ_AIREAD_MAX_TOKENS,
          thinking: { type: "disabled" }, output_config: { effort: "low" },
          system: prompt.system, messages: [{ role: "user", content: prompt.user }],
        }),
      });
      const body = await response.json().catch(() => null) as { stop_reason?: string; usage?: Usage; content?: { type: string; text?: string }[] } | null;
      const spent = aiReadUsageCostMicroUsd(body?.usage);
      if (!response.ok) throw new CrossCheckCallError(spent ?? 0);
      if (!body || body.stop_reason !== "end_turn") throw new CrossCheckCallError(spent);
      const text = body.content?.find(block => block.type === "text")?.text ?? "";
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start < 0 || end <= start) throw new CrossCheckCallError(spent);
      try { return { answer: JSON.parse(text.slice(start, end + 1)) as unknown, costMicroUsd: spent }; }
      catch { throw new CrossCheckCallError(spent); }
    },
  };
}

/** True when the switch is on with a key; the gate in runAiRead still checks the environment and tenant. */
export function aiReadSwitchedOn(): boolean {
  return process.env.JOBGUARD_SQ_AIREAD === "on" && Boolean(process.env.JOBGUARD_SQ_AIREAD_KEY);
}

/**
 * The AI reading of the note when it ran and passed every check ({ read: true }), else the rules reader's proposal
 * unchanged ({ read: false }). Never throws.
 */
export async function aiReadCapture(fallback: JobRecordProposal, sourceId: string, transcript: string, tenantId: string, ledger: () => SpendLedger,
  options?: { unsure?: readonly { start: number; end: number }[] }, transport?: Fetch): Promise<{ proposal: JobRecordProposal; read: boolean }> {
  try {
    const enabled = process.env.JOBGUARD_SQ_AIREAD === "on";
    const key = process.env.JOBGUARD_SQ_AIREAD_KEY;
    const model = enabled && key ? anthropicAiReadModel(key, transport) : null;
    const cap = aiReadDailyCapMicroUsd();
    const outcome = await runAiRead(fallback, sourceId, transcript, model, {
      enabled, tenantId, practiceTenantId: DEMO_TENANT_ID, environment: process.env.JOBGUARD_ENV,
      reserve: worst => ledger().reserve(worst, cap),
      settle: (day, worst, actual) => ledger().settle(day, worst, actual),
      timeoutMs: 30_000,
    }, options);
    return outcome.status === "read" ? { proposal: outcome.proposal, read: true } : { proposal: fallback, read: false };
  } catch {
    return { proposal: fallback, read: false };
  }
}
