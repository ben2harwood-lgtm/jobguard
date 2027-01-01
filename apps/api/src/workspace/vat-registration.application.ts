import { PracticeAccessError, VatGateError, VatGateRepository, type VatRegistrationCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { VatGateError, vatRegistrationV1, type VatRegistrationCommand } from "@jobguard/db";

// Q133: the firm's VAT registration, which the V2 invoice issue gate requires. Builder-only.
export class VatRegistrationApplication {
  private readonly access: PracticeAccess;
  private readonly vat: VatGateRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.vat = new VatGateRepository(pool);
  }

  async read() {
    const { context, sessionId } = await this.authorize();
    return this.vat.registration(context, sessionId);
  }

  /** G1 walk fault 9: the answers this job's last issued invoice was given, for the next invoice to start from. */
  async lastIssuedAnswers(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const { context } = await this.access.job(jobId);
    return this.vat.lastIssuedAnswers(context, this.sessionId, jobId);
  }

  async record(command: VatRegistrationCommand) {
    const { context, sessionId } = await this.authorize();
    return this.vat.register(context, sessionId, command);
  }

  private async authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.session();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return { context, sessionId: this.sessionId };
  }
}

