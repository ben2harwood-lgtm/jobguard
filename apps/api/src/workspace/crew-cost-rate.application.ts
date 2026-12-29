import { CrewCostRateError, CrewCostRateRepository, PracticeAccessError, crewCostRateQueryV1,
  type CrewCostRate, type CrewCostRateCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export type { CrewCostRate, CrewCostRateCommand };

/** Q129 (DF-4): the signed-in firm owner's cost day-rate for each crew record. Builder-only. V2 only. */
export class CrewCostRateApplication {
  private readonly access: PracticeAccess;
  private readonly rates: CrewCostRateRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.rates = new CrewCostRateRepository(pool);
  }

  async list(query: unknown): Promise<CrewCostRate[]> {
    const { context, sessionId } = await this.authorize();
    if (!crewCostRateQueryV1.safeParse(query).success) throw new CrewCostRateError("CREW_COST_RATE_INVALID");
    return this.rates.list(context, sessionId);
  }

  async record(input: CrewCostRateCommand): Promise<CrewCostRate> {
    const { context, sessionId } = await this.authorize();
    return this.rates.record(context, sessionId, input);
  }

  private async authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.session();
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return { context, sessionId: this.sessionId };
  }
}
