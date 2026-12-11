# 2268 — Q149B final invoice deductions on the paper (RED money)

Local V2 only: the migration is a no-op outside jobguard_v2_local, without the
v2_practice_firm policy on app.job or 2267's app.v2_final_invoice_deduction, or
when not run by the bootstrap's administrator pass. Bootstrap applies it after
2267.

No new relation. Two definers, owned by jobguard_migration and granted to nobody
(only the V2 final invoice routine calls them):

- app.v2_final_deduction_text(tenant, job, kind, net, tax): for a final invoice,
  one line per issued stage invoice of the job ("Less stage invoice NUMBER: Net
  GBP: x | VAT GBP: y", copied from the stage invoice row) and the net, VAT and
  total now due. Empty when the job has no stage invoice, or for a supplementary
  invoice. It takes 2267's job lock (key 130), the one the stage invoice issue
  guard takes, so the paper and 2267's deduction record list the same invoices.
  STAGE_INVOICES_EXCEED_FINAL when the stage invoices would take more than the
  final invoice's full net or VAT.
- app.v2_record_final_deductions: 2267's recorder without its
  V2_FINAL_DEDUCTIONS_PDF_PENDING hold, so a final invoice on a job with stage
  invoices now issues, with its deductions on the paper and in the record.

2222's V2 copy of app.issue_lock_bound_customer_invoice (already changed by 2253
and 2267) is re-installed from the live definition with one added line straight
after its full "Total GBP" line: the deduction text. Main's own PDF code, main's
customer_invoice figures (full net, VAT and total) and main's databases are
unchanged. The Q74 parity helper allows exactly this line.

Order: re-running 2267 alone puts its hold back on the recorder. Re-run 2268
after it, as the bootstrap does.

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
re-run 2267 (the hold returns: a final invoice on a job with stage invoices is
refused again) and keep the rows.
