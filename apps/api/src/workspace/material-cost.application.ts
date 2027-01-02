import { MaterialCostError, MaterialCostRepository, PracticeAccessError, materialCostQueryV1,
  type MaterialSeedCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { MaterialCostError, materialCostQueryV1, materialSeedV1, type MaterialCostView, type MaterialSeedCommand } from "@jobguard/db";

// Q130 (DF-5): builder-only costs behind the accepted quote's price-book material lines, seeded once per accepted revision.
export class MaterialCostApplication {
  private readonly access: PracticeAccess;
  private readonly costs: MaterialCostRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.costs = new MaterialCostRepository(pool);
  }

  async read(jobId: string, query: unknown) {
    const { context, sessionId } = await this.authorize(jobId);
    if (!materialCostQueryV1.safeParse(query).success) throw new MaterialCostError("MATERIAL_COST_INVALID");
    return this.costs.read(context, jobId, sessionId);
  }

  async seed(jobId: string, command: MaterialSeedCommand) {
    const { context, sessionId } = await this.authorize(jobId);
    return this.costs.seed(context, jobId, sessionId, command);
  }

  private async authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.access.job(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return { context, sessionId: this.sessionId };
  }
}
