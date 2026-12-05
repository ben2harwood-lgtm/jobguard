import type { Pool } from "pg";
import { DEMO_MEMBERSHIP_ID, FinalAccountCommandService, PracticeAccessError, readV2JobProofStatement, v2ProofEditor, withTenant,
  type TenantTransaction } from "@jobguard/db";
import { finalAccountCommandV1 } from "./final-account.contracts.js";
import { PracticeAccess } from "./practice-access.js";

/**
 * V2-AUTH-2 (Q90): build and read the final account for a linked V2 builder. Main's final-account build
 * reads the proof requirement through 0734's job_proof_requirement, which refuses a linked session by design
 * (lp6), so "Build final account" gave REQUEST_BINDING_REFUSED on V2 (H1 B9). This runs main's own
 * FinalAccountCommandService unchanged, with one difference: it reads the requirement through 2122's V2 reader.
 * That reader runs inside main's transaction, so every read and the build re-check the builder's verified
 * linked credential and bound firm there (app.v2_work_plan_editor); a revoked or expired link commits nothing.
 * Main's money code is given the shared practice membership, as everywhere else on the practice stack.
 */
export class V2FinalAccountApplication {
  private readonly access: PracticeAccess;
  /** Main's service with the V2 proof reader; main's lock screen reads the account through it too. */
  readonly service: FinalAccountCommandService;

  constructor(private readonly pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.service = new FinalAccountCommandService(pool, (db, jobId, revisionId) => this.readProof(db, jobId, revisionId));
  }

  async get(jobId: string) {
    const practice = await this.access.job(jobId);
    return { version: 1 as const, environment: "synthetic_demo" as const, jobId, account: await this.service.read(practice.context, jobId) };
  }

  async build(jobId: string, raw: unknown) {
    const practice = await this.access.job(jobId);
    const command = finalAccountCommandV1.parse(raw);
    // Refuse before main's command runs; the reader checks again inside main's transaction.
    await withTenant(this.pool, practice.context, db => this.boundSession(db));
    await this.service.assemble(practice.context, { version: command.version, commandId: command.commandId,
      actorMembershipId: DEMO_MEMBERSHIP_ID, jobId, expectedRevision: command.expectedRevision });
    return this.get(jobId);
  }

  private async boundSession(db: TenantTransaction) {
    if (!this.sessionId || !await v2ProofEditor(db, this.sessionId)) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.sessionId;
  }

  private async readProof(db: TenantTransaction, jobId: string, revisionId?: string) {
    return readV2JobProofStatement(db, await this.boundSession(db), jobId, revisionId);
  }
}
