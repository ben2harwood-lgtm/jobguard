# 2325 · V2 billing invoice job rule (H1 FL-01, RED firm)

Pre-pilot hardening item FL-01, from the #1308 (2189) desktop Codex LATER list.
The V2 bootstrap discovers `tools/v2/migrations/2325_v2_billing_invoice_job_rule.sql`
as a late migration (it declares `-- v2-after: 2189_v2_firm_lock_money`). It copies
2189's database-name, port and data-directory fence verbatim and requires app.job's
`v2_practice_firm` policy, 2106's `app.v2_job_hidden` and 2189's invoice helper.

2189's `app.v2_billing_invoice_visible` decided whether the bound firm sees every
job an invoice represents with its own copy of app.job's ownership CASE. If the job
rule changed, invoices would have kept the old one. 2325 replaces the helper so that
each job the invoice names (each fact's composition line job and each match's line
job, exactly as 2189) is asked through `app.v2_job_hidden`, the job rule itself.

Behaviour is the same for every id the billing core writes. One difference:
`v2_job_hidden` matches a job id in any letter case, where 2189 compared text, so a
composition line naming another firm's job in capitals now hides the invoice (it
showed before). Ids that name no job still hide nothing.

The owner stays `jobguard_migration` (the function is replaced under that role), which
keeps EXECUTE on `v2_job_hidden` after 2320. Runtime keeps EXECUTE on the helper only.
No table, policy or other routine changes.

Rollback: forward-fix is preferred. Re-running 2189 restores its body (its CREATE OR
REPLACE is unconditional); the bootstrap would then re-apply 2325 on its next start
unless this file is removed in the same change.

Tests (`tools/v2/firm-lock/FL-2.checks.mjs`, loaded by the V2 seed suite):
- the helper's source calls `app.v2_job_hidden` and holds no copy of the ownership
  rule; owner, definer and the 2320 grants are checked;
- the unmatched cross-firm invoice stored with firm B's job id in capitals is read by
  no firm (firm A read it before 2325);
- the existing cross, unmatched and same-firm mixed invoice tests are unchanged;
- the 2189 install-over-data test re-applies 2325 after each 2189 run, so the
  first install over data and two more runs give the bootstrap's exact catalog.
