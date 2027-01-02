import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** The longest a store review sign-in may stay open. A fixed code can be guessed at slowly, so it always ends. */
export const STORE_REVIEW_MAX_DAYS = 60;
/** The made-up firm must be named this way when the operator invites it, so a real builder's firm never qualifies. */
export const STORE_REVIEW_FIRM_PREFIX = "Store review";
/** Every session token a set code opens starts with this, so it is recognised after the setting changes or goes. */
export const STORE_REVIEW_TOKEN_PREFIX = "review-";

/** 12345678, 98765432 and the like: each digit one step on from the last. */
const isRun = (code: string) => [1, 9].some(step => [...code].every((digit, i) => i === 0 || (Number(code[i - 1]) + step) % 10 === Number(digit)));

const settingsV1 = z.object({
  JOBGUARD_STORE_REVIEW_EMAIL: z.email().max(320),
  // Eight digits like every other code, but not one a person would try first.
  JOBGUARD_STORE_REVIEW_CODE: z.string().regex(/^\d{8}$/u).refine(code => new Set(code).size >= 5 && !isRun(code)),
  JOBGUARD_STORE_REVIEW_TENANT_ID: z.guid(),
  JOBGUARD_STORE_REVIEW_UNTIL: z.iso.datetime(),
});

/**
 * App store reviewers (Google Play, Apple) can't read a mailbox, so they need one sign-in whose code stays the same.
 * It covers ONE address that is the sole owner of ONE made-up firm, in the pilot only, until a set time.
 * It changes only which code the ordinary challenge stores: the address must already be a known user, and the same
 * rate limits, five attempts, ten-minute expiry, single use and session rules apply. Nothing is emailed while the
 * window is open; once it ends the address gets ordinary emailed codes again. A code or session made under one set of
 * settings works only while exactly those settings are in force, so changing or removing any of them ends both.
 */
export class StoreReviewSignIn {
  private constructor(private readonly email: string, readonly code: string, readonly tenantId: string,
    readonly until: number) {}

  /** Off unless every setting is present and valid, and the end is no more than 60 days off. A bad setting never affects
   * anyone else's sign-in. */
  static from(environment: string, raw: Record<string, string | undefined>, now = Date.now()): StoreReviewSignIn | undefined {
    if (environment !== "pilot_no_charge") return undefined;
    const parsed = settingsV1.safeParse(raw);
    if (!parsed.success) return undefined;
    const value = parsed.data;
    if (Date.parse(value.JOBGUARD_STORE_REVIEW_UNTIL) - now > STORE_REVIEW_MAX_DAYS * 86_400_000) return undefined;
    return new StoreReviewSignIn(value.JOBGUARD_STORE_REVIEW_EMAIL.trim().toLowerCase().normalize("NFC"),
      value.JOBGUARD_STORE_REVIEW_CODE, value.JOBGUARD_STORE_REVIEW_TENANT_ID.toLowerCase(),
      Date.parse(value.JOBGUARD_STORE_REVIEW_UNTIL));
  }

  /** Is this the reviewer's address? The one-firm rule and the mailbox-proof refusal hold for it even after the window ends. */
  isReviewer(email: string): boolean {
    const a = Buffer.from(email), b = Buffer.from(this.email);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Names exactly these settings. The provider keys it before use, so the code can't be read back from it. */
  get settings(): string { return JSON.stringify([this.email, this.code, this.tenantId, this.until]); }

  /** Is the window open now? */
  isOpen(now: number): boolean { return now < this.until; }

  /** The reviewer may be an owner of the one named made-up firm and belong to nothing else. */
  admits(memberships: readonly { tenant_id: string; role: string; name: string }[]): boolean {
    const only = memberships.length === 1 ? memberships[0]! : undefined;
    return only !== undefined && only.tenant_id.toLowerCase() === this.tenantId && only.role === "owner"
      && only.name.startsWith(STORE_REVIEW_FIRM_PREFIX);
  }
}
