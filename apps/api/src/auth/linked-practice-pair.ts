import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Pool } from "pg";
import { PracticeAccessError } from "@jobguard/db";
import { AuthError } from "./auth-provider.js";
import { createIdentityApplication, type IdentityApplication } from "./identity.application.js";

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
/**
 * One cookie read the way Next's route parser reads it (value URI-decoded), so the gate checks the exact value a
 * route will use. Answers null when the header names the cookie more than once or its value won't decode: Next
 * would pick a different copy, so the caller refuses instead of guessing.
 */
export function soleCookie(header: string | undefined, name: string): string | undefined | null {
  const values = (header ?? "").split(";").map(part => part.trim())
    .filter(part => part.slice(0, part.includes("=") ? part.indexOf("=") : part.length) === name)
    .map(part => part.slice(name.length + 1));
  if (values.length === 0) return undefined;
  if (values.length > 1) return null;
  try { return decodeURIComponent(values[0]!); } catch { return null; }
}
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
    const identity = soleCookie(cookie, "jobguard_session"), pair = soleCookie(cookie, pairingCookie), secret = env.AUTH_CODE_SECRET;
    if (identity === null || pair === null || soleCookie(cookie, "jg_session") !== practice) throw new AuthError("UNAUTHENTICATED");
    if (!secret || secret.length < 32 || !verifyPracticePair(pair, identity, practice, secret)) throw new AuthError("UNAUTHENTICATED");
    await linkedOwnerSession(application(), identity);
  };
}

const gateRegistry = globalThis as typeof globalThis & { __jobguardV2GatePool?: Pool; __jobguardV2GateIdentity?: IdentityApplication };
/**
 * V2-PAIR-1, for the local V2 stack's web proxy: one gate in front of every /api route, so a route that builds its
 * application directly (rather than through the workspace helper) still can't be used with a copied linked
 * practice cookie. Answers "UNAUTHENTICATED" to refuse, or null when the request carries no linked practice
 * cookie or carries it with its exact browser pairing. Any failure refuses.
 */
export async function linkedPracticeRequestRefusal(cookie: string | undefined,
  env: Record<string, string | undefined>): Promise<"UNAUTHENTICATED" | null> {
  const practice = soleCookie(cookie, "jg_session");
  if (practice === null) return "UNAUTHENTICATED";
  if (!practice || !z.string().uuid().safeParse(practice).success) return null;
  try {
    if (!env.DATABASE_URL) throw new AuthError("UNAUTHENTICATED");
    const pool = gateRegistry.__jobguardV2GatePool ??= new Pool({ connectionString: env.DATABASE_URL, max: 2, application_name: "jobguard-v2-practice-gate" });
    const identity = gateRegistry.__jobguardV2GateIdentity ??= createIdentityApplication(env);
    await linkedPracticePairCheck(pool, () => identity, env)(cookie, practice);
    return null;
  } catch { return "UNAUTHENTICATED"; }
}
