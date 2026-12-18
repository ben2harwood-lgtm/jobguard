# 2344 · V2 invoice numbers per firm (H1 IV-01b, RED money/firm)

Pre-pilot item IV-01b (MUST before sales). Every V2 practice firm shares one backing
tenant. 2308 therefore kept invoice prefixes unique across that tenant, because main's
`customer_invoice` has `UNIQUE(tenant_id, invoice_number)`, and it refused another
firm's prefix with PREFIX_TAKEN. That refusal told one firm which prefixes another firm
uses (#1464 desktop Codex P1, 7745539950). 2344 gives each firm its own numbering
namespace, so two firms may both issue `INV-1`:

- `app.v2_invoice_number_run`: drops `UNIQUE(tenant_id, prefix)`. The key
  `(tenant_id, firm_key)` still gives one run per firm.
- `app.v2_invoice_number`: `UNIQUE(tenant_id, invoice_number)` becomes
  `UNIQUE(tenant_id, firm_key, invoice_number)`. It also adds
  `UNIQUE(tenant_id, document_id, invoice_number)`. The per-firm number and
  per-document keys stay.
- `app.customer_invoice`, on the V2 database only:
  - A new column `v2_firm_key` holds the firm of the invoice's own job. A BEFORE INSERT trigger
    (`app.v2_customer_invoice_firm`, a definer owned by jobguard_migration) sets it, ignoring any value
    the writer sends. For a practice job it is `practice:` plus the job's namespace digest. For an
    imported practice job with no digest, it is the bound firm, but only when that firm owns the job
    (2106's rule). It never comes from the session alone. A CHECK keeps it NULL outside the practice tenant.
  - Main's tenant-wide `UNIQUE(tenant_id, invoice_number)` is replaced by two partial unique indexes:
    `(tenant_id, v2_firm_key, invoice_number)` where a firm is set, and `(tenant_id, invoice_number)`
    where none is set (every other tenant, practice fixtures whose job isn't visible, and invoices
    issued before 2344).
  - Existing invoices are not backfilled, because main's immutability trigger forbids updates. The
    pilot database starts empty.
- `app.v2_set_invoice_number_run`:
  - 2308's body without the cross-firm prefix checks. The run only moves forward,
    so going back to an old prefix of the firm's own can't repeat one of its numbers.
  - A reserved prefix (CN, COPY, CREDIT, DEMO, DRAFT, PROFORMA, SAMPLE, TEST, VOID)
    is refused with PREFIX_UNAVAILABLE unless the firm already runs it. This is
    #1464's rule; 2344 replaces #1464.
  - Repository, route and screen use PREFIX_UNAVAILABLE ("That prefix can't be used.
    Choose another.").
- `app.v2_stage_invoice` (Q149, 2322), when present: `UNIQUE(tenant_id, invoice_number)`
  becomes `UNIQUE(tenant_id, firm_key, invoice_number)`.
- The definers' owner policies on both run tables now see only the bound firm's rows
  (2308 let them read every firm's, for the prefix check).

Lookups by invoice number outside a job or a firm: none in V2. Billing facts and
allocation runs are keyed by job, and payments by invoice id.

Applied like 2308: only by the V2 bootstrap's administrator pass (late migration).
It is a no-op in the shared runner and outside the V2 database. It raises if 2308 is
missing. Safe to run twice. Tests that re-run 2308 re-run 2344 after it.

Rollback: forward-fix is preferred. Re-running 2308 restores its setter and its broad
owner policies, but not the dropped unique keys. Once two firms share a number, a
tenant-wide key can't come back.

Tests (`tools/v2/seed.integration.test.mjs`, "H1 IV-01b"):
- A second firm holds the very same invoice number.
- One firm can't hold a number twice.
- An unallocated customer invoice is refused.
- The catalog has no tenant-wide key left, and the outside-practice index is present.
- Reserved prefixes are refused alike, also behind a stale revision.
- Firm B may use firm A's prefix.
- A firm keeps a reserved prefix it already runs.
- The Q150 tests now expect firm B to be able to share a prefix.
