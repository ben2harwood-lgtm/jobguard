// EP-A4a: the principal and tenant-context shapes identity builders code against are FROZEN at v1
// (docs/contracts/contractor-authority-freeze-v1.md). Type-level pins, kept in apps/api so CI typecheck (tsc over src) enforces them.
import { describe, expect, expectTypeOf, it } from "vitest";
import type { AuthenticatedMembership, VerifiedTenantContext } from "@jobguard/db";

type Visible<T> = { [K in keyof T as K extends string ? K : never]: T[K] };

describe("EP-A4a principal freeze v1", () => {
  it("AuthenticatedMembership exposes exactly identityUserId, tenantId and membershipId, all readonly strings", () => {
    expectTypeOf<Visible<AuthenticatedMembership>>().toEqualTypeOf<{ readonly identityUserId: string; readonly tenantId: string; readonly membershipId: string }>();
    // Branded: a plain object with the same fields is not a principal.
    expectTypeOf<{ identityUserId: string; tenantId: string; membershipId: string }>().not.toMatchTypeOf<AuthenticatedMembership>();
    expect(true).toBe(true);
  });
  it("VerifiedTenantContext exposes exactly tenantId, and is branded", () => {
    expectTypeOf<Visible<VerifiedTenantContext>>().toEqualTypeOf<{ readonly tenantId: string }>();
    expectTypeOf<{ tenantId: string }>().not.toMatchTypeOf<VerifiedTenantContext>();
    expect(true).toBe(true);
  });
});
