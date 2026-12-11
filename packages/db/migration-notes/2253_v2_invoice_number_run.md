# 2253 — Q150 per-firm invoice number run (RED money)

Local V2 only: the migration is a no-op outside jobguard_v2_local, without the
v2_practice_firm policy on app.job, or when not run by the bootstrap's
administrator pass. Bootstrap applies it after 2252 (and so after 2222, whose
V2 final invoice routine it changes).

Two new relations, both FORCE RLS keyed by the practice tenant and the bound firm
(restrictive firm_key lock), owned by jobguard_migration, runtime SELECT only:

- app.v2_invoice_number_run: one row per firm with its prefix, next number,
  highest number issued and revision. next_number > highest_issued always.
  Prefixes are unique across the practice tenant (all V2 practice firms share
  one backing tenant, and main's customer_invoice keeps UNIQUE(tenant_id,
  invoice_number)); a number is PREFIX-n and a prefix has no hyphen, so two
  firms' numbers never collide.
- app.v2_invoice_number: each number a firm has issued, with the document kind
  (final, stage, deposit, credit) and document id; unique per firm number, per
  invoice number and per document.

Two definers, owned by jobguard_migration:

- app.v2_set_invoice_number_run(credential, prefix, next, expected_revision):
  the owner's setting. The credential digest must be a live owner credential of
  the bound firm (app.v2_work_plan_editor). Forward only, version-checked,
  PREFIX_TAKEN when another firm uses the prefix or has ever issued a number
  under it. Runtime may execute it.
- app.v2_allocate_invoice_number(tenant, kind, document): the next number of the
  bound firm's run, under the run's row lock, inside the issuing transaction. A
  refusal or rollback consumes nothing; a document that already has a number
  gets the same one back. INVOICE_NUMBER_RUN_REQUIRED when the firm has no run.
  Granted to nobody: only issuing routines owned by jobguard_migration call it.

- app.v2_vat_gate_hold(tenant, job, command): Q133's gate again inside the
  issuing transaction, under the registration's shared advisory lock. The issue
  command needs its checklist (V2_INVOICE_GATE_REQUIRED), and the firm must
  still be registered with the number that checklist was given
  (VAT_REGISTRATION_CHANGED). Granted to nobody.

2222's V2 copy of app.issue_lock_bound_customer_invoice is re-installed from the
live definition with one substitution: main's two DEMO-CUST sequence lines
become the hold then the allocation. Owner, config and grants are unchanged. The Q74 parity
test allows exactly that substitution and 2222's predicate swap. A second run is
a no-op (the substitution is already there).

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
re-run 2222 (the final invoice returns to main's DEMO-CUST numbering) and keep
the rows.

Renumbered 9 Dec 2026: was 2213 (briefly 2231) while stacked on Q133; re-cut on v2/main after B1 (2222, was 2201) and B2 (2229) landed. The SQL bytes are unchanged; its comments still name 2201 and 2213.
