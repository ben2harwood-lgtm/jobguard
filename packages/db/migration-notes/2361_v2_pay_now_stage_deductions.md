# 2361 — customer pay-now takes off the stage invoices (Q149B-PAYNOW, RED money)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm
policy on app.job or 2322's app.v2_final_invoice_deduction, or when not run by
the bootstrap's administrator pass. A late migration, after 2322.

identity.customer_practice_pay_now (0633, latest body 0765) worked the amount to
pay out as total less credits less receipts. A V2 final invoice also deducts the
job's stage invoices, so the customer was shown too much. The live definition is
re-installed with one added line that takes off this invoice's deduction rows
(net plus VAT, as stored). Owner, SECURITY DEFINER, config and grants are kept.

One added policy, lp11_customer_billing_read on app.v2_final_invoice_deduction,
the same rule 0765 puts on the invoice, credit notes and receipts: SELECT for
jobguard_migration only, inside an authorised customer scope whose purpose is
billing, and only for that scope's own job. Without it the reader sees no
deductions, because a customer's session has no bound firm. No new relation, no
grant, and no change for jobguard_runtime.

Not changed: app.pay_now_fake_attempt (0648), the builder's preview. It refuses
every database except jobguard_synthetic_demo, so it can't run on V2. Whoever
retargets it to V2 must take the deductions off there too, in the balance and in
the snapshot facts.

Expand-only; safe to run twice. Forward fix preferred. To roll back, drop the
policy and re-install 0765's definition of the routine: the page then overstates
again on a job with stage invoices.
