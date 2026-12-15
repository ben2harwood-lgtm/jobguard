# 2327 · V2 invoice prefix answer (H1 IV-01a, RED firm)

Pre-pilot hardening item IV-01, the firm part only. 2308's
`app.v2_set_invoice_number_run` refused a prefix with PREFIX_TAKEN only when another
practice firm ran it or had issued a number under it, so the refusal told one
practice firm about another firm's prefix.

Practice firms share one backing tenant, and main's `customer_invoice` keeps
`UNIQUE(tenant_id, invoice_number)`, so prefixes must stay unique across that tenant.
2327 re-installs the setter with one change: the refusal is now `PREFIX_UNAVAILABLE`,
raised at the same point (after the editor, input, version and backwards checks) for
another firm's prefix and for a reserved prefix (CN, COPY, CREDIT, DEMO, DRAFT,
PROFORMA, SAMPLE, TEST, VOID: numbers that would read as a credit, test or void
document). A firm keeps a reserved prefix it already runs. The repository, route and
screen use the new code; the screen says "That prefix can't be used. Choose another."

Limit: a refused prefix that isn't on the reserved list is still known to be
unavailable. Only separate numbering per tenant (pilot firms on their own tenants)
removes that.

Applied like 2308: only by the V2 bootstrap's administrator pass (late migration),
a no-op in the shared runner and outside the V2 database. Same owner
(`jobguard_migration`) and grants. It raises if 2308's setter is missing.

Rollback: forward-fix is preferred. Re-running 2308 restores its setter (and its
PREFIX_TAKEN, which the repository no longer maps, so that answer becomes a 503);
revert the code in the same change.

Tests (`tools/v2/seed.integration.test.mjs`): another firm's prefix and four reserved
prefixes get the identical 409 body; behind a stale revision both get the same
version conflict; nothing is saved; a firm already running a reserved prefix keeps it
and moves it forward. Upgrade: re-running 2308 gives a different answer; 2327 over
it restores the bootstrap's setter, and two more runs change nothing. The Q74 2222
rerun test and the Q150 2308 rerun test re-apply 2327 after 2308.
