import { describe, expect, it } from "vitest";
import { STORE_REVIEW_MAX_DAYS, StoreReviewSignIn } from "./store-review-sign-in.js";

const tenant = "7a000000-0000-4000-8000-0000000000aa", until = "2027-02-01T00:00:00Z";
const settings = { JOBGUARD_STORE_REVIEW_EMAIL: "Review@Firm.example", JOBGUARD_STORE_REVIEW_CODE: "48210735",
  JOBGUARD_STORE_REVIEW_TENANT_ID: tenant.toUpperCase(), JOBGUARD_STORE_REVIEW_UNTIL: until };
const end = Date.parse(until), day = 86_400_000;

describe("store review sign-in settings", () => {
  it("exists only in the pilot, with every setting present and valid", () => {
    expect(StoreReviewSignIn.from("pilot_no_charge", settings)).toBeDefined();
    for (const environment of ["synthetic_demo", "production", ""]) expect(StoreReviewSignIn.from(environment, settings)).toBeUndefined();
    expect(StoreReviewSignIn.from("pilot_no_charge", {})).toBeUndefined();
    for (const key of Object.keys(settings)) {
      expect(StoreReviewSignIn.from("pilot_no_charge", { ...settings, [key]: "" }), key).toBeUndefined();
      expect(StoreReviewSignIn.from("pilot_no_charge", { ...settings, [key]: undefined }), key).toBeUndefined();
    }
  });
  it("refuses a code a person would try first", () => {
    for (const code of ["00000000", "12121212", "11223344", "1234567", "123456789", "abcdefgh"]) {
      expect(StoreReviewSignIn.from("pilot_no_charge", { ...settings, JOBGUARD_STORE_REVIEW_CODE: code }), code).toBeUndefined();
    }
  });
  it("knows only its own address, however the setting was typed", () => {
    const review = StoreReviewSignIn.from("pilot_no_charge", settings)!;
    expect(review.isReviewer("review@firm.example")).toBe(true);
    for (const other of ["review@firm.example.com", "xreview@firm.example", "owner@firm.example", ""]) expect(review.isReviewer(other), other).toBe(false);
  });
  it("closes at its end time, and an end further off than the limit is closed too", () => {
    const review = StoreReviewSignIn.from("pilot_no_charge", settings)!;
    expect(review.isOpen(end - 1)).toBe(true);
    expect(review.isOpen(end)).toBe(false);
    expect(review.isOpen(end - STORE_REVIEW_MAX_DAYS * day)).toBe(true);
    expect(review.isOpen(end - STORE_REVIEW_MAX_DAYS * day - 1)).toBe(false);
  });
  it("admits the sole owner of the one firm and nobody else", () => {
    const review = StoreReviewSignIn.from("pilot_no_charge", settings)!, owner = { tenant_id: tenant, role: "owner" };
    expect(review.admits([owner])).toBe(true);
    expect(review.admits([])).toBe(false);
    expect(review.admits([{ ...owner, role: "admin" }])).toBe(false);
    expect(review.admits([{ ...owner, tenant_id: "7a000000-0000-4000-8000-0000000000bb" }])).toBe(false);
    expect(review.admits([owner, { ...owner, tenant_id: "7a000000-0000-4000-8000-0000000000bb" }])).toBe(false);
  });
});
