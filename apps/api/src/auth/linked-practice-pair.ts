import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Pool } from "pg";
import { PracticeAccessError } from "@jobguard/db";
import { AuthError } from "./auth-provider.js";
import type { IdentityApplication } from "./identity.application.js";

/** V2-PAIR-1: a linked practice session is valid only in the exact browser that linked it. */
export const pairingCookie = "jg_practice_pair";
function boundedTokens(identity: string, practice: string) {
  return identity.length > 0 && identity.length <= 256 && z.string().uuid().safeParse(practice).success;
}
export function practicePairReceipt(identity: string, practice: string, secret: string): string {
  if (!boundedTokens(identity, practice)) throw new PracticeAccessError("UNAUTHENTICATED");
  return `v1.${createHmac("sha256", secret).update(JSON.stringify(["jobguard:linked-practice-pair:v1", identity, practice])).digest("hex")}`;
}
export function verifyPracticePair(receipt: string | undefined, identity: string | undefined, practice: string | undefined, secret: string): boolean {
  if (!receipt || !/^v1\.[a-f0-9]{64}$/.test(receipt) || !identity || !practice || !boundedTokens(identity, practice)) return false;
  return timingSafeEqual(Buffer.from(receipt), Buffer.from(practicePairReceipt(identity, practice, secret)));
}
/** The single owner membership that linked entry requires. Live identity remains the authority. */
export async function linkedOwnerSession(application: IdentityApplication, identityToken: string | undefined) {
  const session = await application.session(identityToken);
  if (session.memberships.length !== 1 || session.memberships[0]!.role !== "owner") throw new AuthError("UNAUTHENTICATED");
  return session;
}
/** SQL reads the private marker written only by linked entry; token spelling does not identify the path. */
export async function isLinkedPracticeSession(pool: Pool, practice: string): Promise<boolean> {
  const { rows: [row] } = await pool.query<{ linked: unknown }>("SELECT app.is_linked_practice_session($1) AS linked",
    [createHash("sha256").update(practice).digest("hex")]);
  return z.boolean().parse(row?.linked);
}
const cookieValue = (header: string | undefined, name: string) =>
  header?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
/** The Nest guard's copy of the web check (enforcePracticePair); app.module provides it under this token. */
export const LINKED_PRACTICE_PAIR = Symbol("LINKED_PRACTICE_PAIR");
export type LinkedPracticePairCheck = (cookie: string | undefined, practice: string) => Promise<void>;
/**
 * A linked practice cookie needs its identity cookie, pairing receipt and live single-owner sign-in, so a
 * forwarded or direct API call can't use it from another browser. Throws AuthError("UNAUTHENTICATED").
 */
export function linkedPracticePairCheck(pool: Pool, application: () => IdentityApplication,
  env: Record<string, string | undefined>): LinkedPracticePairCheck {
  return async (cookie, practice) => {
    if (!await isLinkedPracticeSession(pool, practice)) return;
    const identity = cookieValue(cookie, "jobguard_session"), secret = env.AUTH_CODE_SECRET;
    if (!secret || secret.length < 32 || !verifyPracticePair(cookieValue(cookie, pairingCookie), identity, practice, secret)) throw new AuthError("UNAUTHENTICATED");
    await linkedOwnerSession(application(), identity);
  };
}
