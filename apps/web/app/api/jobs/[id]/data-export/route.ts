import { NextResponse } from "next/server";
import { builderDataKeeping, keepingFailure, keepingHeaders, keepingMode } from "../../../../lib/v2-data-keeping-server";

export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ id: string }> };

// V2 practice: everything this firm holds about the job, as one JSON download, for the builder only.
export async function GET(_request: Request, { params }: RouteContext) {
  if (!keepingMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: keepingHeaders });
  try {
    const jobId = (await params).id;
    const data = await (await builderDataKeeping()).exportJob(jobId);
    return new NextResponse(JSON.stringify(data), { headers: { ...keepingHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="job-${data.jobId}-records.json"` } });
  } catch (error) {
    if (error instanceof Error && error.message === "KEEPING_EXPORT_TOO_LARGE") {
      return new NextResponse("This job has too many records for one download. Please contact support for a copy.", {
        status: 413, headers: { ...keepingHeaders, "Content-Type": "text/plain; charset=utf-8" } });
    }
    return keepingFailure(error);
  }
}
