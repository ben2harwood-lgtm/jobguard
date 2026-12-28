BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;

  -- Deployment control plane, not tenant data. Only the bootstrap administrator
  -- inserts this singleton. Service roles can ask the boolean, never read/write it.
  CREATE TABLE IF NOT EXISTS app.v2_deployment (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    mode text NOT NULL CHECK (mode IN ('rehearsal', 'pilot')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE app.v2_deployment OWNER TO jobguard_migration;
  ALTER TABLE app.v2_deployment ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_deployment FORCE ROW LEVEL SECURITY;
  REVOKE ALL ON app.v2_deployment FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_worker;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid='app.v2_deployment'::regclass AND polname='deployment_reader') THEN
    CREATE POLICY deployment_reader ON app.v2_deployment FOR SELECT TO jobguard_migration USING (true);
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_deployment_immutable() RETURNS trigger
    LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
  BEGIN
    RAISE EXCEPTION 'V2_DEPLOYMENT_IMMUTABLE' USING ERRCODE='42501';
  END $fn$;
  ALTER FUNCTION app.v2_deployment_immutable() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_deployment_immutable() FROM PUBLIC;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='app.v2_deployment'::regclass AND tgname='v2_deployment_immutable') THEN
    CREATE TRIGGER v2_deployment_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON app.v2_deployment
      FOR EACH STATEMENT EXECUTE FUNCTION app.v2_deployment_immutable();
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_is_pilot() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT EXISTS (SELECT FROM app.v2_deployment WHERE singleton AND mode='pilot')
  $fn$;
  ALTER FUNCTION app.v2_is_pilot() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_is_pilot() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_is_pilot() TO jobguard_runtime, jobguard_identity, jobguard_session_lookup;
END $v2$;

COMMIT;
