import type { PoolClient } from "pg";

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
export async function recordAvailable(client: Writer) {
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
