# 2378 · Whose customer is it, without reading every firm's history

`app.v2_party_hidden` hides another firm's customers and sites (2106, 2303). A party belongs to the firm whose job it is
bound to, or was made or changed on. That second part came from the payload of audit events, and row security keeps a
payload test out of an index. So each customer on screen read every firm's party events: 0.7 seconds each with 20,000
other firms' jobs in the shared practice tenant, and over a minute for the jobs list.

2378 adds:

- `app.v2_party_job` (tenant, kind, party, job): which job each customer or site was made or changed on. An
  `AFTER INSERT` trigger on `app.audit_event` writes it with the three `job.parties` events. The migration fills it from
  the events already there. Row security is on with no policy, and no application role has a grant.
- `v2_audit_party_job`, a partial index on `app.audit_event` (tenant, subject) for those three events, so a firm's page
  can start from its own jobs.
- `v2_import_source`, an index on `app.job_import_v3` (tenant, source job).
- `app.v2_party_hidden` again, with its audit arm reading `app.v2_party_job`. Every other line is 2303's.
- 2106's policy `v2_practice_import_receipt` again, finding the job by its id instead of comparing ids as text. One import's
  receipt used to run the firm lock on every firm's jobs. The same receipts are hidden.

Every page of a job first lists the jobs its firm owns (`practiceOwnedJobsSql`). It went back from every imported job in
the shared tenant, at about a millisecond each: 0.3 seconds a page with 300 of them. It now goes forward from the firm's own
jobs to what was imported from them, and finds the same jobs.

The change also starts four reads from the firm's own jobs, with the same rows and order: a job's customer page, the
invoices beside the jobs list, what has been sent, and the live jobs offered for a piece of inbound mail.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice. `CREATE INDEX` and the first fill hold writes to
`app.audit_event`, under a second at pilot size. It must be installed by a role that reads every audit event, and stops
if it isn't.

Rollback: put 2106's `v2_practice_import_receipt` policy back, run 2303 again (it puts its own rule back), then 2321, then drop the trigger, `app.v2_note_party_job()`,
`app.v2_party_job` and the two indexes.

Tests (`tools/v2/seed.integration.test.mjs`): "Party speed" compares the old rule and the new one for every customer and
site, for two firms and with no firm set; checks every event has its row and that the application can't read or write the
relation; and checks a customer page is unchanged, and reads none of them, with 3,000 of another firm's customers added. "Owned
jobs" compares the old and new list of a firm's jobs, imports included, checks each firm sees the same import receipts as
before, and checks 500 imports it doesn't own aren't read.
