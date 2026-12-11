# 2249 — Q151 V2-DF-6a bring your customers in (RED firm)

Local V2 only: the migration is a no-op outside jobguard_v2_local or without the
v2_practice_firm policy on app.job. Bootstrap applies it after 2106, 2184 and 2223.

- app.v2_imported_party: one immutable row per customer a firm imported from a pasted
  list or CSV file. It names the ordinary app.customer (and app.site, when the row had
  an address) the import wrote, the import id, and a digest of the row as read. The
  primary key (tenant, firm, row digest) makes the same row imported again add nothing.
  No cell text is kept here; the customer and site revisions hold it, as for a customer
  typed on a job.
- app.v2_party_hidden (2106) is redefined with one arm first: a customer or site the
  current firm imported is visible to that firm, job or no job. The rest of 2106's body
  is unchanged, so another firm still sees it only if one of its own jobs reaches it.
- app.v2_audit_event_firm (2106, as 2184 left it) gains 'imported_party', resolved by
  this relation's firm_key; every other arm is unchanged.

FORCE RLS keyed by tenant and bound firm (2027's firm-keyed shape); migration
ownership; runtime SELECT/INSERT only.

Builder-only: the route resolves the firm's owner (app.v2_work_plan_editor) before any
read or write. No import file is kept.

Expand-only. Restart bootstrap is safe. A rerun of 2106 or 2184 alone takes the new
arms out, so rerun 2249 after them (the bootstrap always does). Forward fix preferred;
to roll back, disable the import route and keep the rows.
