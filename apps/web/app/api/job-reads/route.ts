import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { JobReadsError } from "@jobguard/api/workspace";
import type { JobReadName } from "@jobguard/api/job-reads-contracts";
import { routeErrorCode } from "../../lib/route-error-code";
import { hasSyntheticSession, practiceFailure } from "../../lib/synthetic-server";
import { workspaceApplication } from "../../lib/workspace-server";

// V2 only. Today, To check, Money and Jobs read a few facts about every job the firm has. This answers them for up to
// 25 jobs in one request, each with the body the job's own route gives. A read that fails says what the screens act on
// (signed out, not allowed or not there, unavailable), as its own route would, and nothing more. Read-only.
export const dynamic = "force-dynamic";
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

const forbidden = new Set(["FORBIDDEN", "WORK_PLAN_EDITOR_REQUIRED", "FINAL_CHECK_FORBIDDEN", "WORK_STATE_FORBIDDEN"]);
const missing = new Set(["NOT_FOUND", "JOB_NOT_FOUND"]);
/** A failed read's status. Quotes and invoices answer 400 for every refusal on their own routes, so they do here. */
function failed(name: JobReadName, error: unknown) {
  const denied = practiceFailure(error);
  if (denied) return denied.status;
  const code = routeErrorCode(error, "INVALID_INPUT");
  if (name === "quotes/acceptance" || name === "customer-invoices") return 400;
  return forbidden.has(code) ? 403 : missing.has(code) ? 404 : 503;
}

/** A job whose quote isn't accepted yet is a normal answer to its schedule read, as on the job's own route. */
function unaccepted(name: string, error: unknown) {
  const code = "SCHEDULE_ACCEPTANCE_REQUIRED";
  return name === "payment-schedule" && routeErrorCode(error, "DATABASE_UNAVAILABLE") === code ? { status: 200, body: { code } } : null;
}

export async function GET(request: NextRequest) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  const list = (name: string) => (request.nextUrl.searchParams.get(name) ?? "").split(",").filter(Boolean);
  try {
    const jobs = await (await workspaceApplication()).jobReads.read({ jobIds: list("jobs"), reads: list("reads") });
    return reply({ version: "job-reads.v1", jobs: jobs.map(job => ({ jobId: job.jobId, tenantId: job.tenantId,
      reads: Object.fromEntries(Object.entries(job.reads).map(([name, outcome]) => [name, outcome.ok ? { status: 200, body: outcome.value }
        : unaccepted(name, outcome.error) ?? { status: failed(name as JobReadName, outcome.error), body: null }])) })) });
  } catch (error) {
    if (error instanceof JobReadsError) return reply({ code: error.code }, 400);
    return practiceFailure(error) ?? reply({ code: "DATABASE_UNAVAILABLE" }, 503);
  }
}
