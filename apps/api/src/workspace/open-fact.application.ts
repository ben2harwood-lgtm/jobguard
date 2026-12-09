import { OpenFactRepository, PracticeAccessError, SpokenQuestionRepository, type OpenFactCommand, type OpenFactQuery,
  type SpokenQuestionCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { OpenFactError, openFactCommandV1, openFactQueryV1, type OpenFact, type OpenFactCommand,
  type OpenFactQuery, type OpenFactReceipt, type SpokenQuestionCommand, type SpokenQuestionDismissal,
  type SpokenQuestionOffer } from "@jobguard/db";

// Logged by hand, or confirmed by the builder from the reviewed spoken quote. Nothing is sent from here.
export class OpenFactApplication {
  private readonly access: PracticeAccess;
  private readonly facts: OpenFactRepository;
  private readonly spoken: SpokenQuestionRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.facts = new OpenFactRepository(pool);
    this.spoken = new SpokenQuestionRepository(pool);
  }

  async read(jobId: string, query: OpenFactQuery) {
    const { context } = await this.authorize(jobId);
    const facts = await this.facts.read(context, jobId, query);
    if (query?.factId !== undefined && facts.length === 0) throw new PracticeAccessError("NOT_FOUND");
    return facts;
  }

  async command(jobId: string, command: OpenFactCommand) {
    const { context } = await this.authorize(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.facts.command(context, jobId, this.sessionId, command);
  }

  // V2-DF-7: questions from the reviewed spoken quote the builder has not yet confirmed or set aside.
  async spokenOffers(jobId: string) {
    const { context } = await this.authorize(jobId);
    return this.spoken.offers(context, jobId);
  }

  async dismissSpoken(jobId: string, command: SpokenQuestionCommand) {
    const { context } = await this.authorize(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.spoken.dismiss(context, jobId, this.sessionId, command);
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
