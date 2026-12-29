import "server-only";
import type { VerifiedTenantContext } from "@jobguard/db";
import { ExtraApprovalRepository, northsideLocalLinks, northsideRun, northsideExtras, northsideRateCard, type NorthsideRate } from "@jobguard/db";
import { demoActor, demoContext, failure, json } from "../../../lib/northside-server";

/** The extras this signed-in member may see, read from the stored rows, plus (for a surveyor) the seeded rate card of each job. */
export async function GET() {
  try {
    const { pool, member, role, sessionId } = await demoActor();
    const context: VerifiedTenantContext = await demoContext(pool, sessionId);
    const extras = await northsideExtras(pool, member, role, context);
    // #1186 round 6 P2-5: each job's rate card loads on its own. One job's failed lookup is named in rateErrors and holds back only that job's
    // pricing controls; the list, the queue and every other job's rates still load (before, one failure made the whole list a 503).
    const rates: Record<string, NorthsideRate[]> = {}, rateErrors: string[] = [];
    if (role === "surveyor") for (const extra of extras) {
      if (extra.state !== "logged" || rates[extra.jobId] || rateErrors.includes(extra.jobId)) continue;
      try { rates[extra.jobId] = await northsideRateCard(pool, member, extra.jobId, context); } catch { rateErrors.push(extra.jobId); }
    }
    const queue = await new ExtraApprovalRepository(pool).queue(context, member.membershipId);
    return json({ settings: await northsideRun(pool, member, context), queue, localLinks: (role === "surveyor" || role === "commercial_manager") ? await northsideLocalLinks(pool, member, context) : [], version: "northside-extras.v1", environment: "synthetic_demo", realExternalActions: 0, role, extras, rates, rateErrors });
  } catch (error) { return failure(error); }
}
