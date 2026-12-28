# Q154 FINAL-CHECK-KEY · Final Check answer receipt key · RED

2270 runs only in jobguard_v2_local, in the V2 bootstrap's administrator pass (as 2103 and 2145 do); the shared
runner and every main database treat it as a no-op. It redefines main's app.record_final_check_disposition (0749)
with main's body and one change: the command receipt's semantic_key is the job and the revealed signal
(`j::text||':'||proof.signal_id::text`) instead of the job alone. app.command_receipt is unique on
(tenant_id, command_type, semantic_key), so before this the second revealed item answered on a job failed with a
unique violation, and the owner could answer only one item per job.

Unchanged: signature, SECURITY DEFINER, search_path, owner and grants (CREATE OR REPLACE keeps them); the
authority, lock and replay order; replay still finds the receipt by command id first, and a second answer to the
same item is still refused by the signal's state and revision. No table, data or grant changes. Receipts written
before 2270 keep their old key; nothing reads that key.

Proof (tools/v2/seed.integration.test.mjs, "Q154 FINAL-CHECK-KEY"): body parity with main (one line changed),
owner/security/config/grants; two revealed items on one job answered through V2 close-out and both replayed.

Main byte-identity (checked 12 Dec 2026): in a database not named jobguard_v2_local, as superuser, with app.job
and the v2_practice_firm policy present so only the name gate stands, running 2270 twice left main's routine with the
same pg_get_functiondef (md5 19a5a351f3937bea4bf6f3460bf8fae4).

Upgrade (checked on a populated V2 stack, 145 receipts): rolling back to 0749 and then applying 2270 twice gives the
same definition as a fresh install, keeps owner jobguard_migration and EXECUTE for jobguard_runtime, and changes no
row in command_receipt, shadow_signal_disposition, final_check_disposition_binding or shadow_commercial_signal. The
pg_get_functiondef diff is the one VALUES line. Receipts written before 2270 keep their job-only key: a later item's
key is job:signal, so the two never collide, and a replay finds its receipt by command id.

Recovery: to roll back, run 0749's CREATE OR REPLACE for app.record_final_check_disposition as the V2 administrator
(checked: it restores main's definition exactly, data untouched). While rolled back, only one item per job can be
answered again. Forward fix preferred. Main is unaffected. Check script:
/mnt/project-files/jobguard-v2/q154/check2270.mjs (project files, not in the repo).
