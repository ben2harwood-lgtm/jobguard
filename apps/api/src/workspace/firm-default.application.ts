import { FirmDefaultError, FirmDefaultRepository, PracticeAccessError, firmDefaultQueryV1,
  type FirmDefaultCommand, type FirmDefaultView } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export type { FirmDefaultCommand, FirmDefaultView };

/** Q147 (DF-16): the signed-in firm owner's defaults, pre-fill only. Builder-only. V2 only. */
export class FirmDefaultApplication {
  private readonly access: PracticeAccess;
  private readonly defaults: FirmDefaultRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.defaults = new FirmDefaultRepository(pool);
  }

  async read(query: unknown): Promise<FirmDefaultView> {
    const { context, sessionId } = await this.authorize();
    if (!firmDefaultQueryV1.safeParse(query).success) throw new FirmDefaultError("FIRM_DEFAULT_INVALID");
    return this.defaults.read(context, sessionId);
  }

  async record(input: FirmDefaultCommand): Promise<FirmDefaultView> {
    const { context, sessionId } = await this.authorize();
    return this.defaults.record(context, sessionId, input);
  }

  private async authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.session();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return { context, sessionId: this.sessionId };
  }
}
