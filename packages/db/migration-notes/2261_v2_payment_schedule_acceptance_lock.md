# 2261 — BL-03: a payment schedule commits only on the quote still accepted (RED money)

Local V2 only: a no-op outside jobguard_v2_local or before 2138's app.v2_payment_schedule exists.
Bootstrap applies it after 2238.

The schedule's fresh write read the job's accepted quote with a plain read, so it could commit after a
concurrent acceptance cancellation and stay on a quote that was no longer accepted. Adds the definer
insert trigger app.v2_payment_schedule_acceptance_guard on app.v2_payment_schedule: it takes a share
lock on the job row (the row acceptance and cancellation update), then checks the job is still accepted
on a document of the row's quote revision with its acceptance row. Otherwise it raises
SCHEDULE_ACCEPTANCE_CHANGED (40001), which the repository maps to SCHEDULE_STALE; nothing is written.

No table, column, policy or grant change; the function has no EXECUTE grant (trigger only). Forward fix
preferred; rollback is dropping the trigger and function.
