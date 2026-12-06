-- LP11-SCOPE-DEADLOCK (migration 2141). Two worker transactions could deadlock in main's
-- app.lp11_open_worker_scope: each deletes every expired worker-scope row before inserting its own, so one
-- transaction holding an advisory lock could wait on an expired row the other had already deleted (and so
-- locked), while the other waited on that advisory lock (40P01 in the V2 seed's K4 and Q99 tests).
-- Inside the V2 database only, this migration redefines the routine with main's own body (0765), and the one
-- change is the cleanup: it skips expired rows another transaction has locked, so cleanup never blocks a scope
-- open. A skipped row goes on the next open once that transaction ends. The lock order (cleanup, then insert)
-- is unchanged. Signature, SECURITY INVOKER, search_path, owner and grants stay main's (CREATE OR REPLACE keeps
-- the owner and grants). Parity test: "LP11-SCOPE-DEADLOCK" in tools/v2/seed.integration.test.mjs.
-- Main's databases: a no-op. Main's migration files are not changed.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2103 is applied, so the routine keeps one owner.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

CREATE OR REPLACE FUNCTION app.lp11_open_worker_scope(p_action uuid) RETURNS uuid
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t uuid;
BEGIN
 PERFORM app.lp10_assert_worker();
 IF app.lp11_request_binding_present() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
 SELECT s.tenant_id INTO t FROM infrastructure.outbox_signal s WHERE s.action_id=p_action;
 IF t IS NULL THEN RAISE EXCEPTION 'WORKER_ACTION_REFUSED' USING ERRCODE='42501'; END IF;
 DELETE FROM control_plane.lp11_worker_scope WHERE ctid IN (SELECT ctid FROM control_plane.lp11_worker_scope
  WHERE expires_at<=clock_timestamp() FOR UPDATE SKIP LOCKED);
 INSERT INTO control_plane.lp11_worker_scope VALUES
  (pg_current_xact_id(),p_action,t,session_user,clock_timestamp()+interval '5 minutes')
 ON CONFLICT(transaction_id) DO NOTHING;
 IF NOT EXISTS(SELECT FROM control_plane.lp11_worker_scope s
  WHERE s.transaction_id=pg_current_xact_id() AND (s.action_id,s.tenant_id,s.executor)=(p_action,t,session_user)) THEN
  RAISE EXCEPTION 'WORKER_ACTION_REFUSED' USING ERRCODE='42501';
 END IF;
 RETURN t;
END $$;
END
$v2$;
COMMIT;
