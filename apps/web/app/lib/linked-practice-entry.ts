import "server-only";
import { cookies } from "next/headers";
import { z } from "zod";
import { AuthError, isLinkedPracticeSession, linkedOwnerSession, pairingCookie, practicePairReceipt, verifyPracticePair } from "@jobguard/api/identity";
import { authenticatePracticeSession, PracticeAccessError } from "@jobguard/db";
import type { Pool } from "pg";
import { identityApplication } from "./identity-server";

export { pairingCookie, practicePairReceipt, verifyPracticePair };
export const practiceSessionMaxAgeSeconds = 7 * 24 * 60 * 60 - 60;
// Same secret validated by identity composition. No fallback key or credential store.
export function linkedPracticeSecret() { return z.string().min(32).parse(process.env.AUTH_CODE_SECRET); }
export function practiceCookieOptions(secure: boolean) {
  return { httpOnly: true, path: "/", sameSite: "strict" as const, secure, maxAge: practiceSessionMaxAgeSeconds };
}
// The receipt and owner rules live in @jobguard/api/identity so the Nest guard applies the same check (V2-PAIR-1).
export async function linkedOwner(identityToken: string | undefined) {
  const application = identityApplication();
  return { application, session: await linkedOwnerSession(application, identityToken) };
}
/** Receipt proves only the exact browser pairing. Live identity and SQL remain authority. */
export async function authenticateLinkedPractice(pool: Pool, token: string | undefined) {
  const jar = await cookies();
  const identity = jar.get("jobguard_session")?.value;
  if (!verifyPracticePair(jar.get(pairingCookie)?.value, identity, token, linkedPracticeSecret())) throw new PracticeAccessError("UNAUTHENTICATED");
  try {
    const owner = await linkedOwner(identity);
    const auth = await authenticatePracticeSession(pool, token);
    return { ...owner, auth };
  } catch (error) {
    if (error instanceof AuthError && error.code === "UNAUTHENTICATED") throw new PracticeAccessError("UNAUTHENTICATED");
    throw error;
  }
}
export async function enforcePracticePair(pool: Pool, token: string | undefined) {
  if (!token || !z.string().uuid().safeParse(token).success) throw new PracticeAccessError("UNAUTHENTICATED");
  const linked = await isLinkedPracticeSession(pool, token);
  if (linked) await authenticateLinkedPractice(pool, token);
  return linked;
}
