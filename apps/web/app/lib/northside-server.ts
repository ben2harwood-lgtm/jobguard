import "server-only";
import type { Pool } from "pg";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ContractorError } from "@jobguard/core";
import { ContractorRepository, EvidenceService, ExtraApprovalError, NorthsidePhotoStorage, WatchdogError, contractorSessionContext, northsideRole, type AuthenticatedMembership, type VerifiedTenantContext } from "@jobguard/db";
import { syntheticPool } from "./synthetic-server";
import { isTrustedBrowserOrigin } from "../api/contractor/origin";

/** ENT-11a: the thin transport for the Northside practice demo. Synthetic mode only; the persisted session names the member and tenant, nothing else does. */
export const noStore = { "cache-control": "no-store" };
export class DemoError extends Error { constructor(readonly code: string, readonly status: number) { super(code); } }
export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: noStore });

export async function demoActor() {
  if (process.env.JOBGUARD_ENV !== "synthetic_demo") throw new DemoError("MODE_FORBIDDEN", 403);
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!sessionId) throw new DemoError("UNAUTHENTICATED", 401);
  const pool = syntheticPool();
  let member: AuthenticatedMembership;
  try { member = await new ContractorRepository(pool).resolveSession(sessionId); } catch { throw new DemoError("UNAUTHENTICATED", 401); }
  const context: VerifiedTenantContext = await contractorSessionContext(pool, sessionId);
  const role = await northsideRole(pool, member, context);
  if (!role) throw new DemoError("UNAUTHENTICATED", 401);
  return { pool, member, role, sessionId };
}
/** Forward the existing bridge's complete stamped value; never retain it in an actor container. */
export async function demoContext(pool: Pool, sessionId: string): Promise<VerifiedTenantContext> {
  return contractorSessionContext(pool, sessionId);
}
/** Northside transport boundaries are closed: no request can name its actual tester or fictional authority. */
export function parseDemoBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new DemoError("INVALID_COMMAND", 422);
  return parsed.data;
}
export function requireOrigin(request: Request) { if (!isTrustedBrowserOrigin(request)) throw new DemoError("ORIGIN_FORBIDDEN", 403); }
export async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  try { const body = await request.json(); if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>; } catch { /* fall through */ }
  throw new DemoError("INVALID_COMMAND", 422);
}
const statusOf: Record<string, number> = { NOT_FOUND: 404, PERMISSION_DENIED: 403, LINK_INVALID: 403, EMAIL_MISMATCH: 403, INVALID_COMMAND: 422, BASIS_REQUIRED: 422, INVALID_BASIS: 422, INVALID_QUANTITY: 422, REVISION_REASON_REQUIRED: 422, RATE_NOT_FOUND: 404, EVIDENCE_NOT_FOUND: 404, UNPRICED: 409, DATABASE_UNAVAILABLE: 503 };
/** Only closed codes leave the server. */
export function failure(error: unknown) {
  if (error instanceof DemoError) return json({ code: error.code }, error.status);
  if (error instanceof ExtraApprovalError) return json({ code: error.code }, statusOf[error.code] ?? 409);
  if (error instanceof WatchdogError) return json({ code: error.code }, 409);
  if (error instanceof ContractorError) return json({ code: error.code }, error.code === "UNAUTHENTICATED" ? 401 : 409);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z_]{3,40}$/u.test(code)) return json({ code }, 409);
  return json({ code: "DEMO_UNAVAILABLE" }, 503);
}

/** Persistent generated originals shared by capture and bundle checks. */
export const practiceStorage = (context: VerifiedTenantContext, jobId: string, pool = syntheticPool()) => NorthsidePhotoStorage.forTenant(pool, context, jobId);
export const evidenceService = (context: VerifiedTenantContext, jobId: string, pool = syntheticPool()) => new EvidenceService(pool, practiceStorage(context, jobId, pool));
/** Moved to @jobguard/db (C4c), so the contractor site-photo route and this demo route make the same practice photo. */
export { practicePng } from "@jobguard/db";
