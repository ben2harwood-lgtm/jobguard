-- Q-06. Practice only. No job end date exists for these contacts.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.v2_imported_party') IS NULL
    OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm')
  THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  ALTER TABLE app.v2_imported_party ADD COLUMN IF NOT EXISTS removed_at timestamptz;
  DROP POLICY IF EXISTS v2_import_change ON app.v2_imported_party;
  CREATE POLICY v2_import_change ON app.v2_imported_party FOR UPDATE TO jobguard_migration
    USING (tenant_id = app.lp11_policy_tenant() AND firm_key = app.current_firm_profile_key())
    WITH CHECK (tenant_id = app.lp11_policy_tenant() AND firm_key = app.current_firm_profile_key());

  -- Even if an upgrade replays 2303's grant, only 2321's identity-creating definer can record ownership.
  CREATE OR REPLACE FUNCTION app.v2_import_insert_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF current_user <> 'jobguard_migration' OR NEW.tenant_id IS DISTINCT FROM app.lp11_policy_tenant()
      OR NEW.firm_key IS DISTINCT FROM app.current_firm_profile_key() OR NEW.removed_at IS NOT NULL THEN
      RAISE EXCEPTION 'V2_IMPORTED_PARTY_REFUSED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_import_insert_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_import_insert_guard ON app.v2_imported_party;
  CREATE TRIGGER v2_import_insert_guard BEFORE INSERT ON app.v2_imported_party
    FOR EACH ROW EXECUTE FUNCTION app.v2_import_insert_guard();

  -- All bindings count, even a superseded one. Check the site separately: it may serve another customer.
  CREATE OR REPLACE FUNCTION app.v2_import_unused(t uuid, c uuid, s uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT NOT EXISTS (SELECT FROM app.job_party_binding b WHERE b.tenant_id = t
      AND (b.customer_id = c OR b.paying_party_id = c OR b.site_id = s))
  $fn$;
  CREATE OR REPLACE FUNCTION app.v2_import_expiry(imported timestamptz) RETURNS timestamptz
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT imported + interval '720 hours'
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_import_unused(uuid,uuid,uuid), app.v2_import_expiry(timestamptz) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_import_unused(uuid,uuid,uuid), app.v2_import_expiry(timestamptz) TO jobguard_runtime;

  -- Stop offering overdue details even before the builder next opens the import screen.
  DROP POLICY IF EXISTS v2_unused_import ON app.customer_revision;
  CREATE POLICY v2_unused_import ON app.customer_revision AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (NOT EXISTS (SELECT FROM app.v2_imported_party i WHERE i.tenant_id = customer_revision.tenant_id
      AND i.customer_id = customer_revision.customer_id AND (i.removed_at IS NOT NULL OR
        (app.v2_import_expiry(i.recorded_at) <= now() AND app.v2_import_unused(i.tenant_id,i.customer_id,NULL)))));
  DROP POLICY IF EXISTS v2_unused_import ON app.site_revision;
  CREATE POLICY v2_unused_import ON app.site_revision AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (NOT EXISTS (SELECT FROM app.v2_imported_party i WHERE i.tenant_id = site_revision.tenant_id
      AND i.site_id = site_revision.site_id AND app.v2_import_expiry(i.recorded_at) <= now()
      AND app.v2_import_unused(i.tenant_id,i.customer_id,i.site_id)));

  -- 2106 restricts reads only. A revision or binding must not reach another firm's import or revive a removed one.
  CREATE OR REPLACE FUNCTION app.v2_import_reference_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE c uuid; payer uuid; s uuid; party app.v2_imported_party; expired boolean;
  BEGIN
    IF TG_TABLE_NAME = 'job_party_binding' THEN
      c := NEW.customer_id; payer := NEW.paying_party_id; s := NEW.site_id;
    ELSIF TG_TABLE_NAME = 'customer_revision' THEN c := NEW.customer_id;
    ELSE s := NEW.site_id;
    END IF;
    FOR party IN SELECT i.* FROM app.v2_imported_party i WHERE i.tenant_id = NEW.tenant_id
      AND (i.customer_id IN (c,payer) OR i.site_id = s) LOOP
      -- Check ownership before taking a lock: FOR SHARE also applies the owner-only UPDATE policy.
      IF party.firm_key IS DISTINCT FROM app.current_firm_profile_key() THEN
        RAISE EXCEPTION 'V2_IMPORTED_PARTY_REFUSED' USING ERRCODE = '42501';
      END IF;
      SELECT i.removed_at IS NOT NULL OR app.v2_import_expiry(i.recorded_at) <= now() INTO expired
        FROM app.v2_imported_party i WHERE i.tenant_id = party.tenant_id AND i.customer_id = party.customer_id FOR SHARE;
      IF NOT FOUND OR (expired AND app.v2_import_unused(party.tenant_id,party.customer_id,NULL)
        AND (party.customer_id IN (c,payer) OR app.v2_import_unused(party.tenant_id,NULL,party.site_id))) THEN
        RAISE EXCEPTION 'V2_IMPORTED_PARTY_REFUSED' USING ERRCODE = '42501';
      END IF;
    END LOOP;
    RETURN NEW;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_import_reference_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_import_guard ON app.customer_revision;
  CREATE TRIGGER v2_import_guard BEFORE INSERT ON app.customer_revision FOR EACH ROW EXECUTE FUNCTION app.v2_import_reference_guard();
  DROP TRIGGER IF EXISTS v2_import_guard ON app.site_revision;
  CREATE TRIGGER v2_import_guard BEFORE INSERT ON app.site_revision FOR EACH ROW EXECUTE FUNCTION app.v2_import_reference_guard();
  DROP TRIGGER IF EXISTS v2_import_guard ON app.job_party_binding;
  CREATE TRIGGER v2_import_guard BEFORE INSERT ON app.job_party_binding FOR EACH ROW EXECUTE FUNCTION app.v2_import_reference_guard();

  -- Keep 0095's mutation refusal except for the exact unused identities inside the checked definer below.
  CREATE OR REPLACE FUNCTION app.v2_import_revision_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF TG_OP = 'DELETE' AND current_user = 'jobguard_migration'
      AND current_setting('app.v2_import_erase',true) = OLD.tenant_id::text || ':' || TG_TABLE_NAME || ':' ||
        (to_jsonb(OLD)->>TG_ARGV[0]) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'commercial revisions and snapshots are immutable' USING ERRCODE = '55000';
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_import_revision_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS immutable_revision ON app.customer_revision;
  CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON app.customer_revision
    FOR EACH ROW EXECUTE FUNCTION app.v2_import_revision_guard('customer_id');
  DROP TRIGGER IF EXISTS immutable_revision ON app.site_revision;
  CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON app.site_revision
    FOR EACH ROW EXECUTE FUNCTION app.v2_import_revision_guard('site_id');

  CREATE OR REPLACE FUNCTION app.v2_change_unused_import(credential text, c uuid, expected integer, action text,
    new_key text, customer_data jsonb, site_data jsonb) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    t uuid := app.lp11_policy_tenant();
    firm text := app.current_firm_profile_key();
    party app.v2_imported_party;
    free_site boolean;
  BEGIN
    IF app.v2_work_plan_editor(credential) IS NULL OR action IS NULL OR action NOT IN ('edit','remove','expire') THEN
      RAISE EXCEPTION 'V2_IMPORTED_PARTY_REFUSED' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO party FROM app.v2_imported_party i WHERE i.tenant_id = t AND i.firm_key = firm
      AND i.customer_id = c AND i.removed_at IS NULL FOR UPDATE;
    IF NOT FOUND OR NOT app.v2_import_unused(t,c,NULL) THEN RETURN false; END IF;
    free_site := app.v2_import_unused(t,NULL,party.site_id);
    IF action = 'expire' THEN
      IF app.v2_import_expiry(party.recorded_at) > now() THEN RETURN false; END IF;
    ELSIF expected IS NULL OR expected IS DISTINCT FROM
      (SELECT max(r.revision) FROM app.customer_revision r WHERE r.tenant_id = t AND r.customer_id = c)
      OR (action = 'edit' AND (NOT free_site OR app.v2_import_expiry(party.recorded_at) <= now()
        OR (customer_data ? 'email' AND lower(customer_data->>'email') NOT LIKE '%.invalid'))) THEN
      RETURN false;
    END IF;

    PERFORM set_config('app.v2_import_erase',t::text || ':customer_revision:' || c::text,true);
    DELETE FROM app.customer_revision WHERE tenant_id = t AND customer_id = c;
    IF free_site AND party.site_id IS NOT NULL THEN
      PERFORM set_config('app.v2_import_erase',t::text || ':site_revision:' || party.site_id::text,true);
      DELETE FROM app.site_revision WHERE tenant_id = t AND site_id = party.site_id;
    END IF;
    PERFORM set_config('app.v2_import_erase','',true);

    IF action = 'edit' THEN
      IF site_data IS NOT NULL AND party.site_id IS NULL THEN
        party.site_id := gen_random_uuid();
        INSERT INTO app.site(tenant_id,id) VALUES(t,party.site_id);
      END IF;
      UPDATE app.v2_imported_party SET row_key = new_key, site_id = party.site_id WHERE tenant_id = t AND customer_id = c;
      INSERT INTO app.customer_revision(tenant_id,id,customer_id,revision,payload)
        VALUES(t,gen_random_uuid(),c,expected+1,customer_data);
      IF site_data IS NOT NULL THEN
        INSERT INTO app.site_revision(tenant_id,id,site_id,revision,payload,match_key)
          VALUES(t,gen_random_uuid(),party.site_id,expected+1,site_data,'{}');
      END IF;
    ELSE
      -- Retain the opaque identities for audit resolution, discard the searchable contact digest.
      UPDATE app.v2_imported_party SET removed_at = clock_timestamp(), row_key = encode(sha256(uuid_send(gen_random_uuid())),'hex')
        WHERE tenant_id = t AND customer_id = c;
    END IF;
    RETURN true;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_change_unused_import(text,uuid,integer,text,text,jsonb,jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_change_unused_import(text,uuid,integer,text,text,jsonb,jsonb) TO jobguard_runtime;
END
$v2$;
COMMIT;
