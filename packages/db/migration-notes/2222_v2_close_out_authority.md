# 2222 — Q74 V2-G6A B1: V2 closes out through main's own routines (RED money)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy
on app.job, or when not run by the bootstrap's administrator pass. Bootstrap applies
it after 2184.

Re-installs six of main's close-out routines with main's own latest body, changing
only the database-name predicate so jobguard_v2_local is also allowed, and there only
for the shared practice tenant: answer_job_proof_statement,
company_final_check_authority, lp11_bind_shadow_job, lp11_lock_practice_approval,
issue_practice_customer_invoice and issue_lock_bound_customer_invoice. Owners,
SECURITY DEFINER, search_path and grants stay main's.

job_proof_authority gets main's body with app.job_proof_session_digest() replaced by
app.v2_job_proof_session_digest(), which needs the signed-in person's own linked
credential (set per transaction by V2's close-out commands, after
app.v2_work_plan_editor and the owner check). A namespace digest alone, no
credential, or a non-owner's credential is refused. Main's commands never set it, so
main's own final account, lock and proof commands still refuse a V2 session.

No table, role or grant change. Main's migration files are unchanged. Forward fix
preferred; rollback is re-running main's latest bodies.

Renumbered 2201 -> 2222 on 9 Dec 2026 after the walk record (2217) landed on v2/main (register next free). SQL bytes unchanged.
