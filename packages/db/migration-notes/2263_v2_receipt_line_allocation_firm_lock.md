# 2263 · V2 firm lock, receipt line allocations (FL-03, RED)

Pre-pilot hardening item FL-03, held for FL-3 by the #1308 (2189) pre-review.
The V2 bootstrap applies `tools/v2/migrations/2263_v2_receipt_line_allocation_firm_lock.sql`
after 2189, whose allocation run policy it relies on. It copies 2001's
database-name, port and data-directory fence verbatim and requires the root job
firm policy and 2189's `v2_practice_firm_invoice` on `billing_allocation_run`.

`app.contractor_receipt_line_allocation` stores one line of a contractor receipt's
allocation run: `job_id` is the run's anchor job and `line_job_id` is the job the
line is for, which can be another job under the same client contract. The plain
anchor-job template would show the anchor's firm a line for a job it can't see.
So, as 2189 does for `billing_line_match`, the table gets two restrictive
policies (FOR ALL, `jobguard_runtime` only):

- `v2_practice_firm`: the standard join to `app.job` on `(tenant_id, job_id)`, which
  the firm-lock guard checks;
- `v2_practice_firm_invoice`: the line's `billing_allocation_run` on
  `(tenant_id, job_id, run_id)` must be visible (2189's rule: the whole invoice is
  the firm's), and the line's own `line_job_id` job must be visible.

Both are created only when missing. No grant changes: the runtime keeps SELECT
only. The table leaves `tools/v2/firm-lock/pending/FL-3.json`; the rest of FL-3 is
still pending.

Rollback: forward-fix is preferred. Dropping the two policies alone is not a
rollback, because the firm-lock guard then fails (the table is no longer listed in
`pending/FL-3.json`). A rollback is a code change and a database change together:
put `app.contractor_receipt_line_allocation` back in `pending/FL-3.json` and take
2263 out of the bootstrap, then drop `v2_practice_firm_invoice` and
`v2_practice_firm` on the table.

Tests (`tools/v2/firm-lock/FL-2.checks.mjs`, loaded by the V2 seed suite): four
fixture lines on firm A's runs, written in one transaction: the same-firm
invoice's run for its anchor job and for firm A's other (imported) job on that
invoice, the same run naming firm B's job, and the cross-firm invoice's run.
Firm A reads the first two; firm B and firm B's real company read none. With both
policies dropped firm A reads all four; the first install over that data restores
the exact policies and hides the two again, and two more runs change nothing. The
fixture lines are removed at the end.
