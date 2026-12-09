import { AccountsExportRepository, PracticeAccessError } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

/** V2-DF-11: the signed-in builder's invoices, payments or supplier bills as one CSV for their accounts. V2 only. */
export class AccountsExportApplication {
  private readonly access: PracticeAccess;
  private readonly exports: AccountsExportRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.exports = new AccountsExportRepository(pool);
  }

  async export(query: unknown) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.session();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.exports.export(context, this.sessionId, query);
  }
}
