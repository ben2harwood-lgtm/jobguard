# 2319 — H1 IP-01 import ownership only through a checked definer (RED firm)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy on
app.job, or without 2303's app.v2_imported_party. Bootstrap applies it straight after 2303.

Why: 2303 granted jobguard_runtime INSERT on app.v2_imported_party, and the table's
foreign keys check only the tenant. V2 practice firms share one backing tenant, so a
row could name a customer or site that another firm reaches through its own job, and
2303's import arm of app.v2_party_hidden would then show that party's revisions to the
importing firm (desktop Codex 7671317926). The app never did this (it derives fresh ids
per firm and writes the customer first), but the database did not stop it.

- app.v2_record_imported_party(row_key, customer, site, import, actor): SECURITY DEFINER
  owned by jobguard_migration. It takes the tenant and firm from the bound request and,
  in one call, creates the app.customer identity (and app.site, when given) and the
  ownership row. A customer or site id that already exists, whoever made it, or that an
  open transaction is creating, fails on the primary key (23505, once that transaction
  ends). So an import can only own a party it made, and no check-then-insert window
  exists (desktop Codex 7672073363). The import repository calls it and then writes the
  first revisions.
- Policy v2_imported_party_record: INSERT for jobguard_migration, bound tenant and firm.
- REVOKE INSERT on app.v2_imported_party FROM jobguard_runtime. Runtime keeps SELECT and
  EXECUTE on the definer. The import repository calls the definer.

Anything that re-runs 2303 (which grants INSERT again) must re-run 2319 after it. The
bootstrap and the seed's "safe to run twice" tests do.

Fresh install: the bootstrap applies it; seed "IP-01" proves firm B can't claim firm A's
bound or imported customer or site, can't insert directly, and sees none of their
revisions, and firm B's claim on an id firm A is creating in an open transaction waits,
then fails when A commits; Q151 and FL-DF6A still pass. Upgrade: applied over a populated stack built
with 2303, existing rows are untouched (no data step) and the same tests pass. The seed's
"Q151: migration 2303 is safe to run twice" runs 2303, then 2319 twice, and checks that
the shape is unchanged and runtime has no INSERT.

Recovery: forward fix preferred. To back it out, GRANT INSERT ON app.v2_imported_party TO
jobguard_runtime and restore the repository's direct INSERT (the previous v2/main
version). The definer and its policy can stay; nothing else depends on them.
