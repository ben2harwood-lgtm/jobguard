import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** The longest a store review sign-in may stay open. A fixed code can be guessed at slowly, so it always ends. */
export const STORE_REVIEW_MAX_DAYS = 60;

const settingsV1 = z.object({
  JOBGUARD_STORE_REVIEW_EMAIL: z.email().max(320),
  // Eight digits like every other code, but not one a person would try first.
  JOBGUARD_STORE_REVIEW_CODE: z.string().regex(/^\d{8}$/u).refine(code => new Set(code).size >= 5),
  JOBGUARD_STORE_REVIEW_TENANT_ID: z.guid(),
  JOBGUARD_STORE_REVIEW_UNTIL: z.iso.datetime(),
});

/**
 * App store reviewers (Google Play, Apple) can't read a mailbox, so they need one sign-in whose code stays the same.
 * It covers ONE address that is the sole owner of ONE made-up firm, in the pilot only, until a set time.
 * It changes only which code the ordinary challenge stores: the address must already be a known user, and the same
 * rate limits, five attempts, ten-minute expiry, single use and session rules apply. Nothing is emailed while the
 * window is open; once it ends the address gets ordinary emailed codes again.
 */
export class StoreReviewSignIn {
  private constructor(private readonly email: string, readonly code: string, readonly tenantId: string,
    private readonly until: number) {}

  /** Off unless every setting is present and valid. A bad or expired setting never affects anyone else's sign-in. */
  static from(environment: string, raw: Record<string, string | undefined>): StoreReviewSignIn | undefined {
    if (environment !== "pilot_no_charge") return undefined;
    const parsed = settingsV1.safeParse(raw);
    if (!parsed.success) return undefined;
    const value = parsed.data;
    return new StoreReviewSignIn(value.JOBGUARD_STORE_REVIEW_EMAIL.trim().toLowerCase().normalize("NFC"),
      value.JOBGUARD_STORE_REVIEW_CODE, value.JOBGUARD_STORE_REVIEW_TENANT_ID.toLowerCase(),
      Date.parse(value.JOBGUARD_STORE_REVIEW_UNTIL));
  }

  /** Is this the reviewer's address? The one-firm rule and the mailbox-proof refusal hold for it even after the window ends. */
  isReviewer(email: string): boolean {
    const a = Buffer.from(email), b = Buffer.from(this.email);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Is the window open now? An end date further off than the limit counts as closed. */
  isOpen(now: number): boolean {
    return now < this.until && this.until - now <= STORE_REVIEW_MAX_DAYS * 86_400_000;
  }

  /** The reviewer may be the owner of the made-up firm and nothing else. */
  admits(memberships: readonly { tenant_id: string; role: string }[]): boolean {
    return memberships.length === 1 && memberships[0]!.tenant_id.toLowerCase() === this.tenantId && memberships[0]!.role === "owner";
  }
}
