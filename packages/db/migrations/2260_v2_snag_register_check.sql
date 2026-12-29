-- SN-01 V2-G1 snag register guard (migration 2260). Two refusals in 2194's app.v2_snag_register_guard stopped
-- ordinary work. (1) A checked event's person could never be the fixed event's person, and every builder row is
-- person 'builder' with no id, so a lone builder (and any builder) could never check a fix the builder recorded,
-- while main's snag route allows it. (2) The firm check compared the row's firm key to the job's own
-- practice_session_digest, so on an imported job the firm owns (no digest of its own, 2106's rule) every owner
-- and person write was refused.
-- Inside the V2 database only, this migration redefines the guard with 2194's body and two changes: the
-- checker-is-fixer refusal applies to crew rows only (the same crew member), and the firm check also passes an
-- imported job with no digest when the row's firm key is the bound firm and app.v2_firm_owns_imported_job says
-- the firm owns it (the same rule app.snag_practice_actor uses in 2193).
-- Unchanged: the trigger, SECURITY INVOKER, search_path, owner (jobguard_migration via SET LOCAL ROLE as in
-- 2194), the event-kind check, the firm lock and every table. Main's databases: a no-op.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_snag_event_person') IS NULL
    OR to_regprocedure('app.v2_firm_owns_imported_job(uuid,uuid)') IS NULL THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_snag_register_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
  DECLARE fixer app.v2_snag_event_person; kind text;
  BEGIN
    -- SN-01: the job's own firm, or an imported job (no digest) the bound firm owns by 2106's rule.
    IF NOT EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (NEW.tenant_id, NEW.job_id)
        AND ((j.practice_session_digest IS NOT NULL AND NEW.firm_key = 'practice:' || j.practice_session_digest)
          OR (j.practice_session_digest IS NULL AND j.provenance = 'imported'
            AND NEW.firm_key = app.current_firm_profile_key()
            AND app.v2_firm_owns_imported_job(NEW.tenant_id, NEW.job_id)))) THEN
      RAISE EXCEPTION 'V2_SNAG_FIRM_MISMATCH' USING ERRCODE = '23514';
    END IF;
    IF TG_TABLE_NAME = 'v2_snag_event_person' THEN
      SELECT e.kind INTO kind FROM app.snag_event e
      WHERE (e.tenant_id, e.job_id, e.snag_id, e.sequence) = (NEW.tenant_id, NEW.job_id, NEW.snag_id, NEW.event_sequence);
      IF kind IS NULL THEN RAISE EXCEPTION 'V2_SNAG_EVENT_MISMATCH' USING ERRCODE = '23514'; END IF;
      -- SN-01: only a crew member is refused as the checker of their own fix; a builder row names no person.
      IF kind = 'checked' AND NEW.person_kind = 'crew' THEN
        SELECT p.* INTO fixer FROM app.snag_event e
        JOIN app.v2_snag_event_person p ON (p.tenant_id, p.snag_id, p.event_sequence) = (e.tenant_id, e.snag_id, e.sequence)
        WHERE (e.tenant_id, e.snag_id) = (NEW.tenant_id, NEW.snag_id) AND e.kind = 'fixed' AND e.sequence < NEW.event_sequence
          AND NOT EXISTS (SELECT FROM app.snag_event f WHERE (f.tenant_id, f.snag_id) = (e.tenant_id, e.snag_id)
            AND f.kind = 'fixed' AND f.sequence > e.sequence AND f.sequence < NEW.event_sequence)
        LIMIT 1;
        IF FOUND AND fixer.person_kind = 'crew' AND fixer.crew_id = NEW.crew_id THEN
          RAISE EXCEPTION 'V2_SNAG_CHECKER_IS_FIXER' USING ERRCODE = '23514';
        END IF;
      END IF;
    END IF;
    RETURN NULL;
  END $guard$;
END
$v2$;
COMMIT;
