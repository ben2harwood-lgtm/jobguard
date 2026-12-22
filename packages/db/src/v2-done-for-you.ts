import type { Pool, PoolClient } from "pg";
import { practiceOwnedJobsSql } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * DFY-1 "Done for you today": a line is written only where the app's own code did the work, inside that work's
 * transaction (2369's app.v2_record_done_for_you). A builder's own press never writes one, and a retry of the
 * same work (same kind and source) writes nothing. Final Check is never listed: its findings stay hidden.
 */
export const doneForYouKinds = ["prices_filled", "plan_drafted", "stage_due", "friday_drafted"] as const;
export type DoneForYouKind = (typeof doneForYouKinds)[number];
/** stage: the payment stage's number (1 = first) for stage_due. sent: for friday_drafted, whether that week's update
 * has been sent since; the card says "Not sent" until it has. */
export type DoneForYouLine = { kind: DoneForYouKind; jobId: string; jobTitle: string; count: number | null; at: string;
  week: string | null; stage: number | null; sent: boolean | null };

type Writer = Pick<PoolClient, "query">;

/** True only in the V2 database that has 2369 applied; everywhere else the record is skipped. */
async function recordAvailable(client: Writer) {
  const { rows } = await client.query<{ ok: boolean }>(
    "SELECT to_regprocedure('app.v2_record_done_for_you(uuid,uuid,text,text,integer)') IS NOT NULL AS ok");
  return rows[0]?.ok === true;
}

export async function recordDoneForYou(client: Writer, line: { tenantId: string; jobId: string; kind: DoneForYouKind;
  sourceRef: string; count?: number }) {
  if (line.kind === "prices_filled" && !(line.count && line.count > 0)) return false;
  if (!(await recordAvailable(client))) return false;
  const { rows } = await client.query<{ written: boolean }>("SELECT app.v2_record_done_for_you($1,$2,$3,$4,$5) AS written",
    [line.tenantId, line.jobId, line.kind, line.sourceRef, line.kind === "prices_filled" ? Math.min(line.count!, 999) : null]);
  return rows[0]?.written === true;
}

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
