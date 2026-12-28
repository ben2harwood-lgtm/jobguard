-- OF-02 V2-E2 reply-link limit (migration 2259). 2158's app.v2_fact_reply_scope_open checked one global count
-- of failed token attempts first: after 20 failures in ten minutes it refused every token, so anyone could send
-- 20 made-up tokens and stop every customer from answering by link for ten minutes.
-- Inside the V2 database only, this migration redefines the routine with 2158's body, and the one change is the
-- order: the token is looked up first, and a live link (unexpired, not cancelled) always opens. The global count
-- now applies only to tokens that don't open a live link. While it is at 20 or more, such a token is refused
-- without recording another failure, so the failure table stays bounded the way it was.
-- Unchanged: signature, SECURITY DEFINER, search_path, owner and grants (CREATE OR REPLACE keeps them); the
-- one-scope-per-transaction check; the per-request advisory lock before the scope row is filled in; the scope and
-- failure tables. A token is 256 random bits, so letting a live link past the count gives no guessing advantage.
-- Main's databases: a no-op.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_fact_reply_request') IS NULL THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_fact_reply_scope_open(h text) RETURNS app.v2_fact_reply_request
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  DECLARE r app.v2_fact_reply_request;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR h IS NULL OR h !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'REPLY_REFUSED' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT FROM control_plane.v2_fact_reply_scope WHERE transaction_id = pg_current_xact_id_if_assigned()) THEN
      RAISE EXCEPTION 'REPLY_REFUSED' USING ERRCODE = '42501';
    END IF;
    INSERT INTO control_plane.v2_fact_reply_scope (transaction_id, token_hash) VALUES (pg_current_xact_id(), h);
    SELECT * INTO r FROM app.v2_fact_reply_request WHERE token_hash = h;
    IF FOUND THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(r.tenant_id::text || ':' || r.id::text, 2013));
      UPDATE control_plane.v2_fact_reply_scope SET tenant_id = r.tenant_id, job_id = r.job_id, request_id = r.id
      WHERE transaction_id = pg_current_xact_id_if_assigned();
      IF r.expires_at > clock_timestamp() AND NOT EXISTS (SELECT FROM app.v2_fact_reply_cancel c
          WHERE (c.tenant_id, c.job_id, c.request_id) = (r.tenant_id, r.job_id, r.id)) THEN
        RETURN r;
      END IF;
    END IF;
    -- OF-02: only a token that doesn't open a live link meets the global count, and at the limit it adds nothing.
    IF (SELECT count(*) FROM control_plane.v2_fact_reply_failure WHERE failed_at > clock_timestamp() - interval '10 minutes') < 20 THEN
      DELETE FROM control_plane.v2_fact_reply_failure WHERE failed_at < clock_timestamp() - interval '1 day';
      INSERT INTO control_plane.v2_fact_reply_failure DEFAULT VALUES;
    END IF;
    DELETE FROM control_plane.v2_fact_reply_scope WHERE transaction_id = pg_current_xact_id_if_assigned();
    RETURN NULL;
  END $f$;
  REVOKE ALL ON FUNCTION app.v2_fact_reply_scope_open(text) FROM PUBLIC;

END
$v2$;
COMMIT;
