import { dailySpendCap, runCrossCheck, type CrossCheckModel } from "@jobguard/ai";
import type { JobRecordProposal } from "@jobguard/core";
import { DEMO_TENANT_ID } from "@jobguard/db";

/**
 * SQ-XCHK (Q131) live wiring. OFF unless JOBGUARD_SQ_XCHK=on AND a key is set in
 * JOBGUARD_SQ_XCHK_KEY AND JOBGUARD_ENV=synthetic_demo AND the tenant is the practice tenant.
 * Ben's own go is needed before anyone sets the switch (packet SQ-XCHK).
 * The model sees only the cleaned note and the saved rows' words; nothing else leaves the catcher.
 */
export const SQ_XCHK_MODEL = "claude-sonnet-5-5" as const;
/** About 1p a quote at Sonnet 5.5 prices; counted at 2p so the cap errs on the safe side. */
export const SQ_XCHK_COST_PENCE = 2;
const DEFAULT_DAILY_CAP_PENCE = 50;

function capFromEnv(): number {
  const raw = process.env.JOBGUARD_SQ_XCHK_DAILY_CAP_PENCE;
  if (raw === undefined) return DEFAULT_DAILY_CAP_PENCE;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

const cap = dailySpendCap(capFromEnv(), SQ_XCHK_COST_PENCE);

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function anthropicCrossCheckModel(key: string, transport: Fetch = fetch): CrossCheckModel {
  return async (prompt, signal) => {
    const response = await transport("https://api.anthropic.com/v1/messages", {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: SQ_XCHK_MODEL, max_tokens: 2_000, system: prompt.system, messages: [{ role: "user", content: prompt.user }] }),
    });
    if (!response.ok) throw new Error(`SQ_XCHK_HTTP_${response.status}`);
    const body = await response.json() as { stop_reason?: string; content?: { type: string; text?: string }[] };
    if (body.stop_reason !== "end_turn") throw new Error("SQ_XCHK_STOP");
    const text = body.content?.find(block => block.type === "text")?.text ?? "";
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("SQ_XCHK_NO_JSON");
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  };
}

/** The reader's proposal, or the same with some prices opened. Never throws. */
export async function crossCheckCapture(proposal: JobRecordProposal, transcript: string, tenantId: string, transport?: Fetch): Promise<JobRecordProposal> {
  try {
    const enabled = process.env.JOBGUARD_SQ_XCHK === "on";
    const key = process.env.JOBGUARD_SQ_XCHK_KEY;
    const model = enabled && key ? anthropicCrossCheckModel(key, transport) : null;
    const outcome = await runCrossCheck(proposal, transcript, model, {
      enabled, tenantId, practiceTenantId: DEMO_TENANT_ID, environment: process.env.JOBGUARD_ENV,
      reserve: cap.reserve, settle: cap.settle, timeoutMs: 20_000,
    });
    return outcome.proposal;
  } catch {
    return proposal;
  }
}
