-- EP-CC-S2c (Enterprise R1, F1/F4/F5): the contractor's commercial reads (0786) show the entitlement state that 0787 enforces. The work list
-- classifier and the entitlement-context and claim-record reads must judge an extra exactly as app.xa_entitlement_guard does, so they call the
-- guard's own routines instead of a copy of their SQL. Four of them become callable by the runtime:
--   app.xa_entitlement_flags, app.xa_entitlement_valid_outcome, app.xa_entitlement_needs_reprice and app.xa_entitlement_inherited_outcome.
-- All four are LANGUAGE sql STABLE, SECURITY INVOKER, owned by jobguard_migration, with a pinned search_path. As invoker routines they read
-- only what the caller's own row-level security already shows it (the tenant_isolation policies: the runtime holds SELECT on every table
-- they read), so a call for another tenant's ids reads nothing, and nothing is written. No body, owner or other grant changes. app.xa_entitlement_blocked,
-- the guard trigger function and the decision writer stay as they are (the readers combine the four results themselves, as blocked does).
BEGIN;

GRANT EXECUTE ON FUNCTION app.xa_entitlement_flags(uuid,uuid,uuid,uuid),app.xa_entitlement_valid_outcome(uuid,uuid,uuid,uuid),
 app.xa_entitlement_needs_reprice(uuid,uuid,uuid,uuid),app.xa_entitlement_inherited_outcome(uuid,uuid,uuid,uuid) TO jobguard_runtime;

COMMIT;
