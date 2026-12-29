import { jobSummary } from "../../../../lib/v2-job-summary";
import { NextResponse } from "next/server";
import { builderDataKeeping, keepingFailure, keepingHeaders, keepingMode } from "../../../../lib/v2-data-keeping-server";

export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ id: string }> };

// V2 practice: everything this firm holds about the job, as JSON or a printable summary, for the builder only.
export async function GET(request: Request, { params }: RouteContext) {
  if (!keepingMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: keepingHeaders });
  try {
    const jobId = (await params).id;
    const data = await (await builderDataKeeping()).exportJob(jobId);
    if (new URL(request.url).searchParams.get("format") === "summary") {
      return new NextResponse(jobSummary(data), { headers: { ...keepingHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="job-${data.jobId}-summary.html"` } });
    }
    return new NextResponse(JSON.stringify(data, null, 2), { headers: { ...keepingHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="job-${data.jobId}-records.json"` } });
  } catch (error) { return keepingFailure(error); }
}
