# LP11-SCOPE-DEADLOCK · worker-scope cleanup · RED

2145 runs only in jobguard_v2_local, in the V2 bootstrap's administrator pass (as 2103 does); the shared runner
and every main database treat it as a no-op. It redefines main's app.lp11_open_worker_scope (0765) with main's
body and one change: the expired-row cleanup deletes only rows it can lock at once
(`ctid IN (... FOR UPDATE SKIP LOCKED)`). Before, two worker transactions could deadlock: each deleted every
expired row first, so one holding an advisory lock could wait on a row the other had already deleted, while the
other waited on that lock (40P01 in the V2 seed's K4 and Q99 tests).

Unchanged: signature, SECURITY INVOKER, search_path, owner (jobguard_migration) and grants (CREATE OR REPLACE
keeps them); the lock order (cleanup, then insert); the scope row and refusal checks. A skipped expired row is
deleted by a later open once its holder ends. No table, data or grant changes.

Proof (tools/v2/seed.integration.test.mjs, "LP11-SCOPE-DEADLOCK"): body parity with main (one line changed),
owner/security/config/grants; two worker logins in the deadlock order finish with no 40P01 and the expired row
gone; an unheld expired row goes on the next open; 2145 is safe to run twice.

Rollback: rerun 0765's definition in the V2 database (forward fix preferred). Main is unaffected.
Renumbered 2141 -> 2145 on 6 Dec 2026 after K3 (2142) landed; register: K6A 2143, DV1 2144. SQL bytes unchanged (its header comment still says 2141).
