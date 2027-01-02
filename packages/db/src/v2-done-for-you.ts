import type { Pool } from "pg";
import { practiceOwnedJobsSql } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

export { doneForYouKinds, recordDoneForYou, type DoneForYouKind, type DoneForYouLine } from "./v2-done-for-you-record.js";
import { recordAvailable, type DoneForYouKind, type DoneForYouLine } from "./v2-done-for-you-record.js";

/** "stage:<quote revision>:<index>" names the stage by its place; people count from 1. */
function stageNumber(source: string) {
  const index = Number(source.split(":").at(-1));
  return Number.isInteger(index) && index >= 0 && index < 999 ? index + 1 : null;
}

/** London calendar day of an instant, as YYYY-MM-DD. */
export function londonDayOf(instant: Date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

export class DoneForYouRepository {
  constructor(private readonly pool: Pool) {}
  /**
   * The caller's lines for one London day, newest first, at most 20. 2369's policies keep other firms' lines out;
   * as Sent does, only jobs this practice session owns are listed, because a shared practice tenant holds other
   * sessions' jobs (practiceOwnedJobsSql).
   */
  async today(context: VerifiedTenantContext, ownerDigest: string, day = londonDayOf(new Date())): Promise<DoneForYouLine[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new Error("DONE_FOR_YOU_DAY_INVALID");
    return withTenant(this.pool, context, async db => {
      if (!(await recordAvailable(db.$client))) return [];
      const { rows } = await db.$client.query<{ kind: DoneForYouKind; job_id: string; title: string | null; item_count: number | null;
        at: string; source_ref: string; sent: boolean | null }>(`${practiceOwnedJobsSql("$2")}
        SELECT d.kind, d.job_id::text, j.title, d.item_count, to_char(d.happened_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at,
          d.source_ref,
          CASE WHEN d.kind='friday_drafted' THEN EXISTS (SELECT FROM app.v2_friday_update f
            WHERE (f.tenant_id,f.job_id)=(d.tenant_id,d.job_id) AND f.week::text=split_part(d.source_ref,':',3)
              AND (f.action='send' OR f.sent_at IS NOT NULL)) END AS sent
        FROM app.v2_done_for_you d JOIN app.job j ON (j.tenant_id,j.id)=(d.tenant_id,d.job_id)
        WHERE d.tenant_id=$1 AND d.job_id IN (SELECT id FROM practice_owned_job)
          AND (d.happened_at AT TIME ZONE 'Europe/London')::date=$3::date
        ORDER BY d.happened_at DESC, d.id LIMIT 20`, [context.tenantId, ownerDigest, day]);
      return rows.map(row => ({ kind: row.kind, jobId: row.job_id, jobTitle: row.title?.trim() || "Untitled job",
        count: row.item_count, at: row.at,
        week: row.kind === "friday_drafted" ? row.source_ref.split(":").at(-1) ?? null : null,
        stage: row.kind === "stage_due" ? stageNumber(row.source_ref) : null,
        sent: row.kind === "friday_drafted" ? row.sent === true : null }));
    });
  }
}
