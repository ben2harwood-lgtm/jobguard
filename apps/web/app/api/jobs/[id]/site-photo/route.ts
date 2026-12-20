import { EvidenceError, PracticeAccessError, saveV2SitePhoto, WatchdogError } from "@jobguard/db";
import { cookies } from "next/headers";
import { z } from "zod";
import { samePageSession } from "../../../../lib/page-session";
import { enforcePracticePair, syntheticPool } from "../../../../lib/synthetic-server";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = (await cookies()).get("jg_session")?.value;
  const refuse = (code: string, status: number) => Response.json({ code }, { status });
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") return refuse("NOT_FOUND", 404);
  if (!session || !samePageSession(request, session)) return refuse("SESSION_CHANGED", 409);
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size < 1 || size > 20 * 1024 * 1024) return refuse("INVALID_SIZE", 413);
  try {
    const pool = syntheticPool();
    if (!await enforcePracticePair(pool, session)) return refuse("NOT_FOUND", 404);
    const result = await saveV2SitePhoto(pool, session, {
      version: request.headers.get("x-photo-version"), jobId: (await params).id,
      commandId: request.headers.get("x-command-id"), expectedVersion: 0,
      capturedAt: request.headers.get("x-captured-at"), contentType: request.headers.get("content-type"),
      bytes: new Uint8Array(await request.arrayBuffer()),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof PracticeAccessError) return refuse("NOT_FOUND", 404);
    if (error instanceof z.ZodError || error instanceof EvidenceError) return refuse("INVALID_PHOTO", 422);
    if (error instanceof WatchdogError) return refuse(error.code, 409);
    return refuse("PHOTO_UNAVAILABLE", 503);
  }
}
