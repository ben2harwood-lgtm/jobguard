# SN-01 · snag register check rule and imported jobs · RED

2260 runs only in jobguard_v2_local, in the V2 bootstrap after 2194 (and 2238); the shared runner and every main
database treat it as a no-op. It redefines 2194's app.v2_snag_register_guard with 2194's body and two changes.

1. Checker rule. 2194 refused a checked event whose person matched the latest fixed event's person. Every builder
   row is person 'builder' with no id, so no builder (a lone builder with no crew included) could ever check a fix
   the builder recorded, while main's snag route allows it. Now only a crew member is refused as the checker of
   their own fix (same crew_id). A builder row names no person, so the register can't claim two builder rows are
   the same person.
2. Imported jobs. 2194 compared the row's firm key to the job's own practice_session_digest, so on an imported job
   the firm owns (no digest of its own) every owner and person write was refused. The firm check now also passes an
   imported job with no digest when the row's firm key is the bound firm and app.v2_firm_owns_imported_job (2106/2135)
   says the firm owns it: the same rule app.snag_practice_actor (2193) uses for the snag list.

Unchanged: the two AFTER INSERT triggers, SECURITY INVOKER, search_path, owner (jobguard_migration via SET LOCAL ROLE
as in 2194), the event-kind check, row security and the firm lock on all three register tables, grants and data.
The UI's "Mark checked" now follows the same rule (checkerRefused in v2-snag-register-label.ts).

Proof (tools/v2/seed.integration.test.mjs, "SN-01"): the builder fixes and then checks the same snag (what a lone
builder must do; the seed has only two fixture firms, so this runs on the builder's own job); a crew member checking
their own fix is still refused with no main event; an imported job the firm owns takes owner, fixed and checked
writes, and the second firm sees none of its register rows; owner, security, config and triggers match 2194's; 2260
is safe to run twice. G1's agreed-outstanding case no longer expects the builder to be refused, and G1's rerun case
reruns 2193, 2194 and then 2260, the bootstrap order.

Rollback: rerun 2194's definition of app.v2_snag_register_guard in the V2 database (forward fix preferred).
