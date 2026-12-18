# 2344 · Invoice numbers unique per firm (H1 IV-01b)

RED money and firm. Pilot firms work in linked practice, so every firm's invoices sit in the one shared practice
tenant. 2308 kept main's tenant-wide uniqueness, so an invoice number prefix was unique across all firms and
`PREFIX_TAKEN` told a firm that some other firm uses a prefix. After 2344 each firm's numbers are its own: two firms
may both run `ACME` and both issue `ACME-1`.

- `app.v2_invoice_number_run`: drops `UNIQUE(tenant_id, prefix)`.
- `app.v2_invoice_number`: `UNIQUE(tenant_id, firm_key, invoice_number)` (`v2_invoice_number_firm_number`) replaces
  `UNIQUE(tenant_id, invoice_number)`. `UNIQUE(tenant_id, document_id)` and the PK `(tenant_id, firm_key, number)`
  stay, so a firm still never issues one number twice and a document still has one number.
- `app.customer_invoice` (V2 database only): main's `UNIQUE(tenant_id, invoice_number)` becomes the partial unique
  index `v2_customer_invoice_main_number` over every number that is not run-shaped (`PREFIX-N`). Main's `SYN-…` and
  `DEMO-CUST-…` numbers stay unique per tenant. A run-shaped number is accepted only when the firm's run allocated
  exactly that number to that invoice (`v2_customer_invoice_run_number` trigger, `V2_INVOICE_NUMBER_NOT_ALLOCATED`),
  so its uniqueness is the run's, per firm. No foreign key references `customer_invoice(tenant_id, invoice_number)`.
- `app.v2_stage_invoice` (Q149 2322, only when present): the same per-firm uniqueness.
- `app.v2_set_invoice_number_run`: 2308's body without the cross-firm prefix checks. A reserved prefix (`CN`, `COPY`,
  `CREDIT`, `DEMO`, `DRAFT`, `PROFORMA`, `SAMPLE`, `TEST`, `VOID`), which reads as a test, void or credit number, is
  refused with `PREFIX_UNAVAILABLE` unless the firm already runs it. The API answers 409 and the screen says "That
  prefix can't be used. Choose another." This supersedes IV-01a (#1464), which proposed the same code.

Applied like 2308: by the V2 bootstrap's administrator pass only (V2 database, `v2_practice_firm` policy present,
superuser); a no-op everywhere else. Safe to run twice. Because it redefines 2308's function, any rerun of 2308 is
followed by 2344 (the seed's rerun tests do this).

Rollback: re-run 2308's function body and re-add the three dropped constraints, which only succeeds while no two
firms share a number.
