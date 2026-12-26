import { EvidenceError, PracticeAccessError, saveV2SitePhoto, WatchdogError } from "@jobguard/db";
import { JobWorkStateError } from "@jobguard/core";
import { cookies } from "next/headers";
import { z } from "zod";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { samePageSession } from "../../../../lib/page-session";
import { phoneCaptureOpen } from "../../../../lib/phone-capture-open";
import { enforcePracticePair, syntheticPool } from "../../../../lib/synthetic-server";

const MAX_BYTES = 20 * 1024 * 1024;

/** Reads the body in pieces and stops as soon as it passes the cap, so an oversized upload is never held whole.
 * A Content-Length is not needed (HTTP/2 and chunked uploads may have none) and is never trusted for the size. */
async function readLimited(request: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); parts.length = 0; return "too_large"; }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const refuse = (code: string, status: number) => Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
  if (!phoneCaptureOpen(process.env)) return refuse("NOT_FOUND", 404);
  // AGENTS.md 5.17: a browser POST must come from a configured origin; request headers never define what counts.
  if (!isTrustedBrowserOrigin(request)) return refuse("ORIGIN_FORBIDDEN", 403);
  const session = (await cookies()).get("jg_session")?.value;
  if (!session || !samePageSession(request, session)) return refuse("SESSION_CHANGED", 409);
  // A declared size over the cap is refused before reading; the read itself is capped whatever is declared.
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_BYTES)) return refuse("INVALID_SIZE", 413);
  try {
    const pool = syntheticPool();
    if (!await enforcePracticePair(pool, session)) return refuse("NOT_FOUND", 404);
    const bytes = await readLimited(request, MAX_BYTES);
    if (bytes === "too_large" || bytes.length === 0) return refuse("INVALID_SIZE", 413);
    const result = await saveV2SitePhoto(pool, session, {
      version: request.headers.get("x-photo-version"), jobId: (await params).id,
      commandId: request.headers.get("x-command-id"), expectedVersion: 0,
      capturedAt: request.headers.get("x-captured-at"), contentType: request.headers.get("content-type"),
      bytes,
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof PracticeAccessError) return refuse("NOT_FOUND", 404);
    if (error instanceof z.ZodError || error instanceof EvidenceError) return refuse("INVALID_PHOTO", 422);
    if (error instanceof WatchdogError) return refuse(error.code, 409);
    // Outside review (Neon, cc8b5056): a locked final account or closed work is final, never a 503 the phone retries.
    if (error instanceof JobWorkStateError) return refuse(error.code, 409);
    return refuse("PHOTO_UNAVAILABLE", 503);
  }
}
