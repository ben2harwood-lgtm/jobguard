import { EvidenceError, PracticeAccessError, readV2WalkPhoto, saveV2WalkPhoto, WalkPhotoLimitError, WatchdogError } from "@jobguard/db";
import { cookies } from "next/headers";
import { z } from "zod";
import { v2FeatureMode } from "@jobguard/core";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { enforcePracticePair } from "../../../../../lib/linked-practice-entry";
import { pageSessionRefusal, samePageSession } from "../../../../../lib/page-session";
import { syntheticPool } from "../../../../../lib/synthetic-server";

type Route = { params: Promise<{ id: string; photoId: string }> };
const MAX = 20 * 1024 * 1024;
// Rehearsal and (G1 walk 28 Dec) the V2 pilot; the save and the read also check the database is marked pilot.
const open = () => v2FeatureMode(process.env) !== null;
const refuse = (code: string, status: number) => Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });

/** Reads at most `max` bytes of the body, stopping as soon as the stream goes past it (null when it does). */
async function readCapped(request: Request, max: number) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return bytes;
}

/** WALK-PHOTO: the bytes of a photo the walk already named (PUT), and the saved original for its thumbnail (GET). */
export async function PUT(request: Request, { params }: Route) {
  if (!open()) return refuse("NOT_FOUND", 404);
  if (!isTrustedBrowserOrigin(request)) return refuse("ORIGIN_FORBIDDEN", 403);
  const session = (await cookies()).get("jg_session")?.value;
  if (!session || !samePageSession(request, session)) return refuse("SESSION_CHANGED", 409);
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX) return refuse("INVALID_SIZE", 413);
  try {
    const pool = syntheticPool();
    if (!await enforcePracticePair(pool, session)) return refuse("NOT_FOUND", 404);
    const { id, photoId } = await params;
    const bytes = await readCapped(request, Math.min(size, MAX));
    if (!bytes || bytes.byteLength !== size) return refuse("INVALID_SIZE", 413);
    const result = await saveV2WalkPhoto(pool, session, {
      version: "walk-photo.v1", jobId: id, photoId, capturedAt: request.headers.get("x-captured-at"),
      contentType: request.headers.get("content-type"), bytes,
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof PracticeAccessError) return refuse("NOT_FOUND", 404);
    if (error instanceof WalkPhotoLimitError) return refuse(error.code, 409);
    if (error instanceof z.ZodError || error instanceof EvidenceError) return refuse("INVALID_PHOTO", 422);
    if (error instanceof WatchdogError) return refuse(error.code, 409);
    if (error instanceof Error && "code" in error && error.code === "POST_LOCK_WORK_REQUIRES_LINKED_JOB") return refuse("JOB_LOCKED", 409);
    return refuse("PHOTO_UNAVAILABLE", 503);
  }
}

export async function GET(request: Request, { params }: Route) {
  if (!open()) return refuse("NOT_FOUND", 404);
  const session = (await cookies()).get("jg_session")?.value;
  const changed = pageSessionRefusal(request, session);
  if (changed) return changed;
  if (!session) return refuse("NOT_FOUND", 404);
  try {
    const pool = syntheticPool();
    if (!await enforcePracticePair(pool, session)) return refuse("NOT_FOUND", 404);
    const { id, photoId } = await params;
    const photo = await readV2WalkPhoto(pool, session, id, photoId);
    if (!photo) return refuse("NOT_FOUND", 404);
    return new Response(new Uint8Array(photo.bytes), { headers: { "Content-Type": photo.contentType,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    if (error instanceof PracticeAccessError) return refuse("NOT_FOUND", 404);
    return refuse("PHOTO_UNAVAILABLE", 503);
  }
}
