# Contractor authority freeze v1 (EP-A4a)

Status: FROZEN on 5 December 2026 for JobGuard Enterprise R1 work (A4b, C4, B6, H1 and the commercial-controls pieces).
Builders can rely on everything listed here without waiting for further authority changes.
The freeze changes no behaviour. It records the authority model already on main, and adds tests that fail if any part of it changes.

## What is frozen

| Part | Where | Frozen as |
|---|---|---|
| Roles | `contractorRoles` in `packages/core/src/contractor.ts` | Nine roles, in order: `owner`, `admin`, `operative`, `supervisor`, `surveyor`, `commercial_manager`, `finance`, `read_only`, `client_approver`. |
| Permissions | `contractorPermissions` | Fourteen permissions, in order, from `organisation.read` to `resident.read`. |
| Role-permission matrix | `contractorPermissionMatrix` | Exactly the permissions each role holds today. |
| Grant scope | `contractorScopeV1` | The JSON Schema of the scope shape: five kinds (`tenant`, `region`, `branch`, `team`, `client`) and a UUID `id`. |
| Decisions | `contractorPermits(grants, permission, target)` | Every answer over the full grant grid: 9 roles, 5 scope kinds, scope id own or other, contract binding none/own/other, assigned or not, awaiting a client decision or not, 14 permissions. That is 15,120 cases, of which 1,764 are allowed. The allowed list and its SHA-256 are stored. |
| Principals | `AuthenticatedMembership` and `VerifiedTenantContext` from `@jobguard/db` | `AuthenticatedMembership` exposes exactly `identityUserId`, `tenantId` and `membershipId` (readonly strings). `VerifiedTenantContext` exposes exactly `tenantId` and keeps its brand, so a plain object cannot stand in for it. |

The exact shapes and decisions are stored in `packages/core/src/contractor-authority-freeze-v1.json`.
`packages/core/src/contractor-authority-freeze.test.ts` rebuilds the grid with `authorityDecisionGrid()` (`packages/core/src/contractor-authority-grid.ts`, not exported from the package) and compares it with that file. It also checks that the stored hash matches the stored allowed list, so a hand edit of the fixture is caught.
The grid covers every grant shape, including shapes the database refuses. The `role_grant` CHECK constraints (migration 0054) admit only 32 of the 135 role, scope-kind and contract-binding combinations: a client scope only for `client_approver`, a contract binding only for `client_approver`, and finance only at tenant level. So 11,536 of the 15,120 cases (about 76%) are synthetic inputs the database would never store. They are kept so that the TypeScript answer for them is frozen too.
The test also checks grant lists (`grantListViolations()`): no grants allow nothing; an unrelated grant beside a qualifying one, in either position, changes nothing; and two grants never combine one grant's permission with the other's scope.

**`contractorPermits` is not the database's authority for every permission.** The ENT-2 conformance test in `packages/db/test/contractor.integration.test.ts` proves that TypeScript and SQL (`app.contractor_allowed`, migration 0054) agree for the operations it names: work-order import, SoR import, the register, batch, revision, assignment, visit, price-list and resident reads. Client approval is different. For a client approver with a decision pending, `contractorPermits` answers yes to `extra.approve`, but `app.contractor_allowed` answers no for every client approver (the same test file asserts this). Client approval is decided by the separate approval-chain routines (migration 0158, `docs/contracts/extra-approval-chain-v1.md` and `extra-client-approval-v1.md`). Never use `contractorPermits` alone as approval authority.
Deliberate v1 choice: `owner` and `admin` hold no `job.read`, `data.export`, `statement.read` or `dashboard.read`. They are organisation administrators, and their reads go through their own routines (for example audit exports and work-order imports). This matches the SQL and ENT-1. The Enterprise R1 plans set no requirement for contractor owners or admins to see jobs. Giving them job access would be a v2 of this model.
Denials caused by a missing target field are not part of this freeze.
`apps/api/src/contractor/authority-principal-freeze.test.ts` pins the principal types with `expectTypeOf`, so `tsc` holds them.

## Change rule

- Do not edit the v1 fixture to make a failing freeze test pass.
- A new role, permission, scope kind or a different decision is a new version (`contractor-authority-freeze.v2`), added beside v1 with its own fixture and an explicit review of every changed decision.
- Refactors that keep every decision the same need no new version.

## What is not frozen

- The SQL authority routines and row-level policies. Their separation proofs are the EP-C5 registry (`apps/api/src/contractor/separation-registry.test.ts`, PR #1196, pending merge).
- Session issuing, sign-in and operative sign-in.
- Which HTTP code a route returns for a refusal. That is part of each route's own contract.
