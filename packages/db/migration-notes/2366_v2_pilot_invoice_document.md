# 2366: PILOT-INVOICE frozen invoice documents (RED money)

This applies to local V2 only. It's a no-op outside jobguard_v2_local, without the v2_practice_firm policy on app.job, without 2322's `app.v2_stage_invoice` or 2324's `app.v2_invoice_no_vat`, and when it isn't run by the bootstrap's administrator pass. It runs after 2324 (`v2-after`), and running it twice changes nothing.

It adds one table, `app.v2_pilot_invoice_document`: the plain invoice a pilot builder hands to their customer (`pilot-invoice.v1`), one row per issued final, stage or deposit invoice. The row is written by TypeScript inside the same transaction that issues the invoice, so an invoice and its document land together or not at all. Every pilot PDF is rendered from this frozen copy.

- Insert-only: an update or delete raises `PILOT_INVOICE_DOCUMENT_IMMUTABLE`.
- An insert must name an invoice of the same firm and job, with the same number, that already exists in `app.customer_invoice` (final) or `app.v2_stage_invoice` (stage, deposit); anything else raises `PILOT_INVOICE_DOCUMENT_REFUSED`.
- A number is unique within its firm only (`UNIQUE (tenant_id, firm_key, invoice_number)`, 2344's rule): every pilot firm shares the pilot tenant and picks its own prefix, so two firms may both hold INV-1. A database that ran the earlier text had a tenant-wide rule; a rerun swaps it.
- Row level security uses the usual firm lock plus the restrictive `v2_practice_firm` policy. The runtime role may only select and insert.

Nothing else changes. Rehearsal and practice never write to this table, and main's practice invoice artifact (2222 and its V2 substitutions) is untouched.

Rollback: drop the table (local V2 only; the pilot PDF then answers not found).
