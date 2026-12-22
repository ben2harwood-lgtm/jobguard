import { v2FeatureMode } from "@jobguard/core";
import type { Pool } from "pg";
import { PracticeAccessError, RamsRepository, RamsError, WorkPlanRepository, ramsCommandV1,
  JobRepository, JobPartiesRepository, ramsWarning, ramsRecordMode, ramsReadyToSign, ramsPlanHash } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";

export class RamsApplication {
  private readonly access: PracticeAccess;
  private readonly plans: WorkPlanRepository;
  private readonly drafts: RamsRepository;
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.plans = new WorkPlanRepository(pool);
    this.drafts = new RamsRepository(pool);
  }
  private async authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1" || v2FeatureMode(process.env) === null) {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    return this.access.job(jobId);
  }
  private async job({ context, membershipId, digest }: Awaited<ReturnType<RamsApplication["authorize"]>>, jobId: string) {
    const job = await new JobRepository(this.pool).readWorkspace(context, ["job:view"], jobId);
    const parties = await new JobPartiesRepository(this.pool).view(context, membershipId, jobId, digest);
    const site = parties.current?.site;
    const address = site ? [...site.addressLines, site.town, site.postcode].filter(Boolean).join(", ") : "Site address not recorded";
    return { title: job.title, address };
  }
  async read(jobId: string) {
    const access = await this.authorize(jobId);
    const { context } = access;
    const job = await this.job(access, jobId);
    const plan = await this.plans.open(context, jobId);
    const drafts = await this.drafts.read(context, jobId);
    const latest = drafts.at(-1);
    const planHash = ramsPlanHash(plan);
    const current = !!latest && latest.quoteRevisionId === plan.quoteRevisionId && latest.planVersion === plan.version &&
      (latest.planHash === undefined || latest.planHash === planHash);
    return { canSign: current && latest.status === "draft" && ramsReadyToSign(latest.sections), version: "rams-screen.v1" as const, environment: ramsRecordMode(), warning: ramsWarning,
      job,
      plan: { quoteRevisionId: plan.quoteRevisionId, planVersion: plan.version, planHash }, drafts };
  }
  async command(jobId: string, raw: unknown) {
    const access = await this.authorize(jobId);
    const { context } = access;
    const parsed = ramsCommandV1.safeParse(raw);
    if (!parsed.success) throw new RamsError("RAMS_INVALID_COMMAND");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const plan = await this.plans.open(context, jobId);
    return this.drafts.command(context, jobId, this.sessionId, parsed.data, plan, await this.job(access, jobId));
  }
}
export { RamsError };
export type RamsScreen = Awaited<ReturnType<RamsApplication["read"]>>;
