# 2368: SUPP-INV invoice for extra work after the final invoice (RED money)

This applies to local V2 only. It's a no-op outside jobguard_v2_local, without the v2_practice_firm policy on app.job, without 2308's `app.v2_invoice_number` or 2366's `app.v2_pilot_invoice_document`, and when it isn't run by the bootstrap's administrator pass. It runs after 2360 and 2366 (`v2-after`), and running it twice changes nothing.

Main's `app.issue_lock_bound_customer_invoice` already issues a supplementary invoice: it bills only the final account lines not yet invoiced, needs the final invoice issued and a final account newer than the locked one that descends from it, works out its own VAT, and refuses a correction or a removal. On V2 three things stopped it. This migration changes only those:

- The issue routine's number line (2308) numbered every invoice as `'final'`. It now passes the invoice's own kind (`p_kind`), so the extras invoice takes the next number of the firm's one run.
- `app.v2_invoice_number`'s document kind rule and `app.v2_allocate_invoice_number`'s kind list accept `'supplementary'`.
- The pilot's frozen plain invoice (2366) accepts `'supplementary'`, which must name an invoice of the same firm, job and number in `app.customer_invoice`, like the final invoice.

A supplementary invoice deducts no stage or deposit invoice (2322 and 2323 act only for `'final'`) and follows the job's one VAT mode (2324 and 2360 act on every issue by its VAT check command). Nothing else in the routine changes. On main's databases nothing happens.

Rollback: rerun 2308, 2322, 2323, 2324, 2360 and 2344 in that order (the routine and allocator go back to `'final'` only), then put back 2308's and 2366's kind rules. A supplementary invoice already issued keeps its row and number.
