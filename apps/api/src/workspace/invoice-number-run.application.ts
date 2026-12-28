import { InvoiceNumberRunRepository, PracticeAccessError, type InvoiceNumberRunCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { InvoiceNumberRunError, invoiceNumberRunV1, type InvoiceNumberRunCommand } from "@jobguard/db";

// Q150: the firm's invoice number run, which every V2 invoice issue takes its number from. Builder-only.
export class InvoiceNumberRunApplication {
  private readonly access: PracticeAccess;
  private readonly runs: InvoiceNumberRunRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.runs = new InvoiceNumberRunRepository(pool);
  }

  async read() {
    const { context, sessionId } = await this.authorize();
    return this.runs.read(context, sessionId);
  }

  async set(command: InvoiceNumberRunCommand) {
    const { context, sessionId } = await this.authorize();
    return this.runs.set(context, sessionId, command);
  }

  private async authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.session();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return { context, sessionId: this.sessionId };
  }
}

