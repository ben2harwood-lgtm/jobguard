import { routeErrorCode } from "../../../../../lib/route-error-code";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";

const authenticated = async () => hasSyntheticSession((await cookies()).get("jg_session")?.value);
// V2-AUTH-2 (Q90): on the local V2 stack a linked builder's lock screen reads the account through the V2 proof
// path, after the exact browser pairing check every V2 route makes (loaded only there). Main is unchanged elsewhere.
async function lockApplication() {
  const workspace = await workspaceApplication();
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return workspace.finalAccountLock;
  const { enforcePracticePair } = await import("../../../../../lib/linked-practice-entry.js");
  await enforcePracticePair(syntheticPool(), (await cookies()).get("jg_session")?.value);
  return workspace.v2FinalAccountLock;
}
function failure(error: unknown) {
  const denied = practiceFailure(error); if (denied) return denied;
  const code = routeErrorCode(error,"DATABASE_UNAVAILABLE");
  const existingLockId = error !== null && typeof error === "object" && "existingLockId" in error ? error.existingLockId : undefined;
  return NextResponse.json({ code, ...(existingLockId ? { existingLockId } : {}) }, { status: /ALREADY_LOCKED|IDEMPOTENCY|STALE|SOURCE_CHANGED/u.test(code) ? 409 : 400 });
}
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await authenticated()) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  try { return NextResponse.json(await (await lockApplication()).get((await params).id)); }
  catch (error) { return failure(error); }
}
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await authenticated()) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  try {
    const body: unknown = await request.json();
    const app = (await lockApplication());
    const result = body !== null && typeof body === "object" && "version" in body && body.version === "lock-bound-invoice.issue.v1"
      ? await app.issueInvoice((await params).id, body)
      : await app.lock((await params).id, body);
    return NextResponse.json(result);
  } catch (error) { return failure(error); }
}
