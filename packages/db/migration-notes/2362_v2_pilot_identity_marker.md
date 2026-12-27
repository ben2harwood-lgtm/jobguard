# 2362 · The identity role reads the V2 pilot marker

2273 created `app.v2_is_pilot()` and granted EXECUTE to `jobguard_identity`, but that role has no
USAGE on schema `app`. Its call therefore failed with 42501 ("permission denied for schema app").
In the pilot, `enterLinkedPracticeCompany` checks the marker on the identity pool, so
`POST /api/auth/practice` returned 403 `TENANT_FORBIDDEN` and no pilot owner could enter their firm.
This was found on a local pilot stack with web, API and worker all in pilot mode.

2362 adds `identity.v2_is_pilot()`, a `SECURITY DEFINER` wrapper over `app.v2_is_pilot()`:
- owner `jobguard_migration`, `search_path` pinned;
- EXECUTE revoked from PUBLIC and granted only to `jobguard_identity`.

Schema `app` is not widened. The TypeScript gate reads the marker through the wrapper on the identity
pool (`requireV2IdentityFeatures`), and every other pool keeps reading `app.v2_is_pilot()`.
Rehearsal is unchanged, because the wrapper answers false wherever `app.v2_is_pilot()` does.
The migration applies only on `jobguard_v2_local`, as 2273 does.
