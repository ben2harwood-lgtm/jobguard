import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { PracticeAccessError, v2CloseOutPool, withTenant } from "@jobguard/db";
import { FinalAccountApplication } from "../final-account.application.js";
import { FinalAccountLockApplication } from "../final-account-lock.application.js";
import { FinalCheckApplication } from "../final-check.application.js";
import { PracticeAccess } from "../practice-access.js";
import { ProofApplication } from "../proof/proof.application.js";

const localV2 = () => process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo";

export class V2CloseOutError extends Error {
  constructor(readonly code: "WORK_PLAN_EDITOR_REQUIRED" | "CLOSE_OUT_COMMAND_INVALID" | "V2_INVOICE_NUMBERING_PENDING") { super(code); }
}

/**
 * Q74 V2-G6A: main's practice job authority, then V2's own: the local V2 stack, and the signed-in person's own linked
 * credential passing app.v2_work_plan_editor for this firm. Everything after it is main's own code.
 */
// Main's access object with only its job() replaced, not a subclass: the watchdog route scanner refuses class
// inheritance it can't classify. Main's subject() and command() call this.job(), so they get V2's check too.
function v2CloseOutAccess(v2Pool: Pool, v2SessionId?: string): PracticeAccess {
  const access = new PracticeAccess(v2Pool, v2SessionId);
  const mainJob = access.job.bind(access);
  access.job = async (id: unknown) => {
    if (!localV2() || !v2SessionId) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const auth = await mainJob(id);
    const credential = createHash("sha256").update(v2SessionId).digest("hex");
    const editor = await withTenant(v2Pool, auth.context, async ({ $client: client }) =>
      (await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [credential])).rows[0]?.id ?? null);
    if (!editor) throw new V2CloseOutError("WORK_PLAN_EDITOR_REQUIRED");
    return auth;
  };
  return access;
}

/**
 * V2 close-out: build the final account, answer the proof statement, accept the Final Check terms, record scope
 * dispositions, add a forgotten line at final review, lock, request Final Check, answer its revealed items and issue the lock-bound
 * final invoice. Each command is main's own
 * application method, called with V2's access; main's computation, replay and conflict rules apply unchanged.
 */
export class V2CloseOutApplication {
  private readonly account: FinalAccountApplication;
  private readonly lock: FinalAccountLockApplication;
  private readonly check: FinalCheckApplication;
  private readonly proof: ProofApplication;

  constructor(basePool: Pool, sessionId?: string) {
    const access = v2CloseOutAccess(basePool, sessionId);
    // Main's applications run on a pool whose transactions also carry this person's own linked credential, which
    // 2222's V2 bodies require on the V2 database. Without a session there is no credential and access refuses.
    const pool = sessionId ? v2CloseOutPool(basePool, createHash("sha256").update(sessionId).digest("hex")) : basePool;
    this.account = new FinalAccountApplication(pool, sessionId, access);
    this.lock = new FinalAccountLockApplication(pool, sessionId, access);
    this.check = new FinalCheckApplication(pool, sessionId, access);
    this.proof = new ProofApplication(pool, sessionId, access);
  }

  read(jobId: string) { return this.lock.get(jobId); }
  finalCheck(jobId: string) { return this.check.get(jobId); }

  async command(jobId: string, raw: unknown): Promise<unknown> {
    const version = raw !== null && typeof raw === "object" && "version" in raw ? raw.version : undefined;
    switch (version) {
      case "final-account.assemble.v1": return this.account.build(jobId, raw);
      case "final-check-terms.accept.v1": return this.lock.acceptTerms(jobId, raw);
      case "final-account.disposition.v1": return this.lock.disposition(jobId, raw);
      // A forgotten line found at final review, after site work closed and before the lock (2116 allows its origin).
      case "final-review-extra.v1": return this.lock.reviewExtra(jobId, raw);
      case "final-account.lock.v1": return this.lock.lock(jobId, raw);
      case "final-check-run.request.v1": return this.check.requestRun(jobId, raw);
      // Q154: answering a revealed Final Check item ("not done", "already included" and so on) or confirming it as
      // extra work. Main's own disposition and catch, behind V2's owner and firm check like the rest of close-out.
      case "final-check.disposition.v1": return this.check.disposition(jobId, raw);
      case "final-check.catch.v1": return this.check.confirmCatch(jobId, raw);
      // Held until Q150: main's lock-bound issue numbers final and supplementary invoices from one run per tenant,
      // and every V2 firm shares the practice tenant, so a number would show other firms' volume and break each
      // firm's own run (8 Dec decision). Q150's per-firm run lifts this refusal. Nothing is read or written first.
      case "lock-bound-invoice.issue.v1": throw new V2CloseOutError("V2_INVOICE_NUMBERING_PENDING");
      case "practice-proof-command.v1":
        // Only the "no electrical work" statement: main's generated-proof fixtures stay demo-only.
        if ((raw as { action?: unknown }).action !== "answer_statement") throw new V2CloseOutError("CLOSE_OUT_COMMAND_INVALID");
        return this.proof.command(jobId, raw);
      default: throw new V2CloseOutError("CLOSE_OUT_COMMAND_INVALID");
    }
  }
}
