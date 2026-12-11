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

Rollback: rerun 0749's definition in the V2 database (forward fix preferred). Main is unaffected.
