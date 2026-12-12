# 2271 · Another practice firm can't tell a firm's job from a missing one (RED: firm, H1 FI-01)

V2 bootstrap applies this after DF-12 (2238). Like the other V2 migrations, it does nothing unless both the dedicated
jobguard_v2_local database and the V2 firm policy exist. Ordinary databases are unchanged.

Practice firms share one backing tenant. 2106 granted runtime EXECUTE on three SECURITY DEFINER helpers that take
any id: `app.v2_job_hidden(tenant, id)`, `app.v2_audit_hidden(tenant, subject, payload)` and
`app.v2_receipt_hidden(tenant, key, result)`. Each answered true for another firm's job and false for an id that
names nothing. So a firm holding a candidate job id could learn that another firm has that job (#1110 desktop Codex
P2, 7311764452, parked as LATER under the round cap).

- No policy calls `v2_job_hidden` or `v2_audit_hidden`. Only definers owned by `jobguard_migration` call them, so
  runtime loses EXECUTE on both.
- `app.command_receipt`'s `v2_practice_job_receipt` policy called `v2_receipt_hidden` with the row's key and result.
  It now calls `app.v2_receipt_row_hidden(tenant, command_id)`, which reads the receipt by its primary key and then
  applies the same rule. An id that names no receipt is hidden, the same as another firm's receipt, so the answer
  tells nothing. The read runs as the owner: `tenant_isolation` binds it to the request's tenant, and the runtime-only
  V2 restrictive policies don't apply to the owner, so the check never calls itself. Runtime loses EXECUTE on the
  old `v2_receipt_hidden`.
- The other runtime helpers that take a job id (`v2_decision_subject_hidden`, `v2_audit_event_hidden`,
  `v2_firm_owns_imported_job`) already answered alike for both. The new seed test checks all of them.

The same item asked for `min(firm_key)` in `app.v2_audit_event_firm` to become `bool_and`. No change is needed:
revision 1 of a crew or rate id is unique per tenant (primary key), and each later revision's foreign key names the
previous revision with the same `firm_key`. So every revision of an id has the first revision's firm. A seed test
proves another firm's runtime insert of revision 1 (23505) and of revision 2 (23503) of a firm's rate is refused, and
that no crew or rate id has two firms. Leaving the function alone also avoids clashing with open PRs that redefine it.

Proof (seed): `H1 FI-01: another firm can't tell…` fails on v2/main (runtime runs `v2_job_hidden`, and the answers
differ) and passes with 2271. The owner still reads its own job's receipts, and the other firm reads none. Q89 and
Q99 receipt cases pass unchanged.

Later migrations: a `CREATE OR REPLACE` of any of these functions keeps the revoke. Only an explicit `GRANT EXECUTE
… TO jobguard_runtime` would bring the old exposure back.

Recovery: to back it out, re-run 2106's two `GRANT EXECUTE … TO jobguard_runtime` lines (and the same for
`v2_receipt_hidden`), recreate `v2_practice_job_receipt` with `v2_receipt_hidden(tenant_id, semantic_key, result)`,
and drop `app.v2_receipt_row_hidden`. No data changes either way.

Correction strategy: forward-fix through a separately allocated migration.
