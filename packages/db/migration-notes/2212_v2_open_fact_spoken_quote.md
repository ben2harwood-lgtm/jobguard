# 2212 · V2-DF-7 spoken-quote questions as open facts (RED)

Local V2 only: a no-op outside jobguard_v2_local, without 2001's v2_practice_firm policy, or before E1's
app.v2_open_fact (2124). The bootstrap applies it after 2189.

app.v2_open_fact gains a second source, 'spoken_quote', with the immutable proposal it came from
(source_proposal_id, foreign key into app.job_record_proposal on the same job), the question's place in
proposal.questions, and an optional span into that proposal's capture source. A spoken-quote fact is
always a customer choice. A partial unique index allows one fact per spoken question. Hand-logged facts
are unchanged: the new columns stay NULL and the source check still accepts 'builder_logged'.

app.v2_spoken_question_dismissal records a question the builder set aside, once per question, with a
tenant-wide unique command id. It has the same tenant/job runtime policy as E1, FORCE RLS, the
restrictive v2_practice_firm lock in this file (FL-1 rule), migration ownership and runtime
SELECT/INSERT only. No new routine or role.

Nothing creates a fact by itself: the builder confirms each question (an E1 log command with a source)
or sets it aside. The span is the reader's cited span, or the question's quoted words when they appear
exactly once in the saved words; otherwise there is none. Audit events carry references and hashes only.

Expand-only. Restart bootstrap is safe (every step checks before it changes). Forward fix preferred.
To roll back, unmount the Work-tab card and route and keep the rows and audit history. No backfill.
