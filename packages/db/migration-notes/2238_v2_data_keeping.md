# 2238 · V2-DF-12 keeping and deleting job data (RED, personal data)

Local V2 only: a no-op outside jobguard_v2_local or without 2001's v2_practice_firm policy. The bootstrap
applies it after 2189.

Ben's rule (8 Dec 2026): a job's records and the builder's saved spoken words are kept for 6 years after
the job ends, 12 when the contract was signed as a deed, then deleted. This migration covers the deed
answer and erasing the saved words. Deleting the job's other records is a later piece.

app.v2_job_keeping is the builder's append-only answer to "was the contract signed as a deed?" (simple or
deed); the latest row counts, and no row means simple. Command ids are unique per tenant.

app.v2_saved_words_erasure records one erased capture source per row. Its BEFORE INSERT check runs as the
caller (so it sees only the firm's rows) under the job's keeping lock. It refuses a source that isn't on
the job, or that another job of any firm also quotes from (app.v2_saved_words_source_shared, a read-only
definer). It also refuses a job that hasn't ended, and a job whose keep period isn't over. Both come from
app.v2_job_keeping_terms:
- Ended: the latest finish, close, cancelled finish, resume or reopen is a finish on site or a close. The
  end date is the job's latest work event, in server time, as a London date.
- Form: a deed answer given after any end stays, so a deed can't be shortened.
- Keep period: the end date plus 6 or 12 years.
It stamps the end time, form and keep-until itself. Its AFTER INSERT definer blanks the source's
content_text, content_bytes and acquisition_metadata.rawFinalText. Hash, kind and dates stay.

capture_source's 0007 immutability trigger is replaced by app.v2_capture_source_guard. The guard refuses
every UPDATE and DELETE except that one blanking: made as jobguard_migration, for the source the erase
routine names in a transaction-local setting, with every other column unchanged. Runtime still has no
UPDATE grant on capture_source.

Both tables have FORCE RLS, a tenant/job runtime policy and the restrictive v2_practice_firm lock in this
file (FL-1 rule). They are owned by migration, and runtime gets SELECT/INSERT only.

Expand-only, except the replaced capture_source trigger (same name, same refusal message otherwise).
Restart bootstrap is safe. Forward fix preferred. To roll back, unmount the Work-tab card and routes.
Keep the rows: an erased source can't be restored.
