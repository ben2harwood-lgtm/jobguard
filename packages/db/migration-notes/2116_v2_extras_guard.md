# 2116 · V2-EXTRAS-GUARD: Extras respects closed work and customer choices (RED money)

Main's Extras commands (price or "Change price", approve, withdraw) checked only
`app.job.status`. Closing site work records a `closed` work-state event and leaves
the job `live`, so all three still ran on a closed job. And "Change price" on a
rejected extra makes a new priced revision, so an extra that a customer choice
(V2-E9) had withdrawn could be re-priced and approved beside the choice's
replacement: two charges for one choice.

2116 adds one BEFORE INSERT trigger, `v2_extras_guard`, on
`app.variation_revision`, `app.variation_approval` and `app.variation_rejection`,
calling `app.v2_guard_extras()` (plpgsql, SECURITY DEFINER owned by
`jobguard_migration`, `search_path = pg_catalog, pg_temp`, EXECUTE revoked from
PUBLIC). For any variation except a Final Check catch (`origin =
'jobguard_catch'`, left alone as 0694 leaves it), inside the command's own
transaction it:

- takes the job row `FOR KEY SHARE NOWAIT`. Close and the final-account lock both
  take the job `FOR UPDATE`, so either they committed first and are seen below,
  or they wait for this command. It never waits itself: the command already holds
  the variation row and the final-account lock takes the job before the
  variations, so waiting could deadlock. A held job is `VARIATION_JOB_BUSY`
  (SQLSTATE 40001), which the repository returns as a plain
  `VARIATION_REVISION_CONFLICT` (409, retry);
- refuses when the job's latest `closed`/`reopened` event is `closed`
  (`JOB_WORK_CLOSED`, the work-state code main already maps to 409), except
  on a final-review extra (`origin = 'final_review'`): final review is how a
  builder adds a forgotten line after closing site work and before the
  final-account lock, which still refuses it;
- refuses a withdrawal once the final account is locked
  (`VARIATION_LOCKED_BY_FINAL_ACCOUNT`; 0694 already refuses a price or an
  approval);
- refuses a new price on a rejected extra that a customer choice withdrew
  (`app.v2_choice_allowance.withdraw_variation_id`, looked up by name so 2116
  applies before or after E9 lands): `VARIATION_WITHDRAWN_BY_CHOICE`, 409.

E9's `app.v2_choice_allowance` forces row security and gives a policy to
`jobguard_runtime` only, so the definer (the table's owner) would read no rows
and miss every withdrawal. When the table exists, 2116 adds
`v2_extras_guard_read`: `FOR SELECT TO jobguard_migration`, rows of the bound
request's own tenant (`app.lp11_policy_tenant()`, as runtime's policy). E9's
migration adds the same policy when it runs after 2116.

Re-pricing any other rejected extra is unchanged, as main allows. Approving a
rejected revision was already refused by main. Main's tables, policies and other
triggers are unchanged. `variation-repository.ts` only maps the two new codes and
runs `reject` through the same mapping as price and approve.

The V2 bootstrap applies 2116 after 2106, only in `jobguard_v2_local`; elsewhere
it is a no-op, which the empty proof records.

Proofs are the EXTRAS-GUARD block in `tools/v2/seed.integration.test.mjs`: after
the real Close command (job still `live`) price, approve and withdraw are all
refused and write nothing; a choice-withdrawn extra can't be re-priced or
approved and only its replacement is charged (the stand-in table mirrors E9's
row security, so the read policy is proven), while a plainly declined extra is
still re-priced and charged; a withdrawal after a final-account lock is refused;
a job held `FOR UPDATE` gives a retryable conflict and no charge; running 2116
twice changes nothing.
