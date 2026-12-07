-- V2-only migration: installed after 2001 by the checked local bootstrap.
BEGIN;
DO $$ BEGIN
 IF current_database() <> 'jobguard_v2_local' THEN
  RAISE EXCEPTION 'V2 inbound mail requires the dedicated rehearsal database';
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS app.v2_inbound_address (
 tenant_id uuid NOT NULL REFERENCES control_plane.tenant(id), firm_key text NOT NULL,
 address varchar(200) NOT NULL UNIQUE, created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,firm_key),
 FOREIGN KEY(tenant_id,created_by) REFERENCES app.membership(tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app.v2_inbound_item (
 tenant_id uuid NOT NULL, firm_key text NOT NULL, id uuid NOT NULL,
 message_id varchar(200) NOT NULL, message_hash char(64) NOT NULL,
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 sender varchar(200) NOT NULL, subject varchar(500) NOT NULL, fixture_id varchar(100),
 state text NOT NULL CHECK(state IN ('needs_job','needs_k6b','filed','dismissed')),
 job_id uuid, document_id uuid, filed_by uuid, revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,firm_key,message_id),
 FOREIGN KEY(tenant_id,firm_key) REFERENCES app.v2_inbound_address(tenant_id,firm_key),
 FOREIGN KEY(tenant_id,job_id) REFERENCES app.job(tenant_id,id),
 FOREIGN KEY(tenant_id,job_id,document_id) REFERENCES app.supplier_document(tenant_id,job_id,id),
 FOREIGN KEY(tenant_id,filed_by) REFERENCES app.membership(tenant_id,id),
 CHECK((state='filed')=(job_id IS NOT NULL AND document_id IS NOT NULL AND filed_by IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS app.v2_inbound_command (
 tenant_id uuid NOT NULL, firm_key text NOT NULL, command_id uuid NOT NULL,
 request_hash char(64) NOT NULL, result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,firm_key,command_id),
 FOREIGN KEY(tenant_id,firm_key) REFERENCES app.v2_inbound_address(tenant_id,firm_key)
);
DO $$ DECLARE n text; BEGIN
 FOREACH n IN ARRAY ARRAY['v2_inbound_address','v2_inbound_item','v2_inbound_command'] LOOP
  EXECUTE format('ALTER TABLE app.%I OWNER TO jobguard_migration',n);
  EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY',n);
  EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY',n);
  IF NOT EXISTS(SELECT FROM pg_policy WHERE polrelid=('app.'||n)::regclass AND polname='v2_firm') THEN
   EXECUTE format('CREATE POLICY v2_firm ON app.%I TO jobguard_runtime USING (
    tenant_id=app.current_tenant() AND firm_key=app.current_firm_profile_key()
    AND (app.current_firm_profile_key() LIKE ''practice:%%'')) WITH CHECK (
    tenant_id=app.current_tenant() AND firm_key=app.current_firm_profile_key()
    AND (app.current_firm_profile_key() LIKE ''practice:%%''))',n);
  END IF;
  EXECUTE format('GRANT SELECT,INSERT ON app.%I TO jobguard_runtime',n);
  EXECUTE format('REVOKE UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON app.%I FROM jobguard_runtime',n);
 END LOOP;
 -- FL: unrouted mail has no job yet, so the item's firm lock is on its own NOT NULL firm_key (the
 -- mailbox's firm), and the job check is a separate restrictive policy that applies once job_id is set.
 IF NOT EXISTS(SELECT FROM pg_policy WHERE polrelid='app.v2_inbound_item'::regclass AND polname='v2_practice_firm') THEN
  CREATE POLICY v2_practice_firm ON app.v2_inbound_item AS RESTRICTIVE FOR ALL TO jobguard_runtime
   USING(firm_key=app.current_firm_profile_key())
   WITH CHECK(firm_key=app.current_firm_profile_key());
 END IF;
 IF NOT EXISTS(SELECT FROM pg_policy WHERE polrelid='app.v2_inbound_item'::regclass AND polname='v2_practice_job') THEN
  CREATE POLICY v2_practice_job ON app.v2_inbound_item AS RESTRICTIVE FOR ALL TO jobguard_runtime
   USING(job_id IS NULL OR EXISTS(SELECT FROM app.job j WHERE j.tenant_id=v2_inbound_item.tenant_id AND j.id=v2_inbound_item.job_id))
   WITH CHECK(job_id IS NULL OR EXISTS(SELECT FROM app.job j WHERE j.tenant_id=v2_inbound_item.tenant_id AND j.id=v2_inbound_item.job_id));
 END IF;
END $$;
GRANT UPDATE(result) ON app.v2_inbound_command TO jobguard_runtime;
GRANT UPDATE(state,job_id,document_id,filed_by,revision) ON app.v2_inbound_item TO jobguard_runtime;
-- 2106 hides a practice audit event unless it resolves to the caller's firm. K6A's inbound_mail events name an
-- inbox item, or (address_created) the address command, so they resolve to that row's firm_key. This is 2106's
-- resolver with one WHEN added; the other branches are unchanged.
CREATE OR REPLACE FUNCTION app.v2_audit_event_firm(t uuid, st text, sr text)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$ BEGIN
  -- plpgsql, so the body is read at the first call: audit_export.v2_firm_key is added further down.
  RETURN CASE st
    WHEN 'firm_profile' THEN (SELECT x.company_key FROM app.firm_profile x WHERE x.tenant_id = t AND x.company_key = sr)
    WHEN 'crew_contact' THEN (SELECT min(x.firm_key) FROM app.v2_crew_contact x WHERE x.tenant_id = t AND x.crew_id::text = sr)
    WHEN 'price_book_rate' THEN (SELECT min(x.firm_key) FROM app.v2_price_book_rate x WHERE x.tenant_id = t AND x.rate_id::text = sr)
    WHEN 'audit-export' THEN (SELECT x.v2_firm_key FROM app.audit_export x WHERE x.tenant_id = t AND x.id::text = sr)
    WHEN 'inbound_mail' THEN coalesce(
      (SELECT x.firm_key FROM app.v2_inbound_item x WHERE x.tenant_id = t AND x.id::text = sr),
      -- A command id is the client's and unique only per firm, so it resolves only when one firm used it.
      (SELECT CASE WHEN count(DISTINCT x.firm_key) = 1 THEN min(x.firm_key) END
        FROM app.v2_inbound_command x WHERE x.tenant_id = t AND x.command_id::text = sr))
  END;
END $fn$;
REVOKE ALL ON FUNCTION app.v2_audit_event_firm(uuid, text, text) FROM PUBLIC;
COMMIT;
