-- v2-after: 2275_v2_pilot_first_owner
-- STORE-REVIEW (RED, sign-in). The app store reviewer's set code opens one made-up firm and nothing else.
--  1. control_plane.v2_store_review_firm names the made-up firms. A firm is marked only as it is created, by the
--     operator's own invite, so a builder's firm can never become one, whatever it is called or the settings say.
--  2. control_plane.v2_store_review_activation is one row per time the set code is switched on. Codes and sessions are
--     tied to that row's id. Switching off or changing a setting ends the row for good; switching back on makes a new
--     one, so nothing opened before comes back, even if nobody tried it in between.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS control_plane.v2_store_review_firm (
    tenant_id uuid PRIMARY KEY REFERENCES control_plane.tenant(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE TABLE IF NOT EXISTS control_plane.v2_store_review_activation (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The API's keyed digest of the exact settings. The settings themselves are never stored.
    settings_digest char(64) NOT NULL CHECK (settings_digest ~ '^[0-9a-f]{64}$'),
    tenant_id uuid NOT NULL REFERENCES control_plane.v2_store_review_firm(tenant_id),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ended_at timestamptz
  );
  CREATE UNIQUE INDEX IF NOT EXISTS v2_store_review_one_open ON control_plane.v2_store_review_activation ((true)) WHERE ended_at IS NULL;
  ALTER TABLE control_plane.v2_store_review_firm ENABLE ROW LEVEL SECURITY;
  ALTER TABLE control_plane.v2_store_review_activation ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON control_plane.v2_store_review_firm, control_plane.v2_store_review_activation
    FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_infrastructure, jobguard_worker;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'control_plane.v2_store_review_firm'::regclass AND tgname = 'v2_store_review_firm_append_only') THEN
    CREATE TRIGGER v2_store_review_firm_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON control_plane.v2_store_review_firm
      FOR EACH STATEMENT EXECUTE FUNCTION control_plane.v2_pilot_append_only();
  END IF;

  -- An activation changes once: it ends. An ended one never opens again.
  CREATE OR REPLACE FUNCTION control_plane.v2_store_review_ends_once() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL
      AND to_jsonb(NEW) - 'ended_at' = to_jsonb(OLD) - 'ended_at' THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'STORE_REVIEW_IMMUTABLE' USING ERRCODE = '55000';
  END $fn$;
  REVOKE ALL ON FUNCTION control_plane.v2_store_review_ends_once() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_store_review_ends_once ON control_plane.v2_store_review_activation;
  CREATE TRIGGER v2_store_review_ends_once BEFORE UPDATE OR DELETE ON control_plane.v2_store_review_activation
    FOR EACH ROW EXECUTE FUNCTION control_plane.v2_store_review_ends_once();

  -- Operator only: a new firm, marked as the made-up one in the same transaction that creates it.
  CREATE OR REPLACE FUNCTION app.v2_pilot_invite_store_review_owner(p_firm_name text, p_owner_email text)
    RETURNS TABLE(firm_key uuid, invitation_id uuid)
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    SELECT i.firm_key, i.invitation_id INTO firm_key, invitation_id FROM app.v2_pilot_invite_first_owner(p_firm_name, p_owner_email) i;
    INSERT INTO control_plane.v2_store_review_firm(tenant_id) VALUES (firm_key);
    RETURN NEXT;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_invite_store_review_owner(text, text) FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_infrastructure, jobguard_worker;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_invite_store_review_owner(text, text) TO jobguard_migration;

  -- Called once as the API or the web app starts, with its settings, or with nulls when the set code is off. The same
  -- settings keep the open activation, so a plain restart signs nobody out. Anything else ends it.
  CREATE OR REPLACE FUNCTION identity.v2_store_review_start(p_settings_digest char(64), p_tenant uuid) RETURNS uuid
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    current_id uuid;
    wanted boolean := app.v2_is_pilot() AND p_settings_digest IS NOT NULL
      AND EXISTS (SELECT FROM control_plane.v2_store_review_firm f WHERE f.tenant_id = p_tenant);
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('store-review-activation', 0));
    IF wanted THEN
      SELECT a.id INTO current_id FROM control_plane.v2_store_review_activation a
        WHERE a.ended_at IS NULL AND a.settings_digest = p_settings_digest AND a.tenant_id = p_tenant;
      IF FOUND THEN RETURN current_id; END IF;
    END IF;
    UPDATE control_plane.v2_store_review_activation SET ended_at = clock_timestamp() WHERE ended_at IS NULL;
    IF NOT wanted THEN RETURN NULL; END IF;
    INSERT INTO control_plane.v2_store_review_activation(settings_digest, tenant_id) VALUES (p_settings_digest, p_tenant) RETURNING id INTO current_id;
    RETURN current_id;
  END $fn$;
  REVOKE ALL ON FUNCTION identity.v2_store_review_start(char, uuid) FROM PUBLIC, jobguard_runtime, jobguard_infrastructure, jobguard_worker;
  GRANT EXECUTE ON FUNCTION identity.v2_store_review_start(char, uuid) TO jobguard_identity;

  -- Is this firm a made-up one, and is this activation still the open one for it?
  CREATE OR REPLACE FUNCTION identity.v2_store_review_state(p_tenant uuid, p_activation uuid) RETURNS TABLE(made_up boolean, live boolean)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT EXISTS (SELECT FROM control_plane.v2_store_review_firm f WHERE f.tenant_id = p_tenant),
      EXISTS (SELECT FROM control_plane.v2_store_review_activation a WHERE a.id = p_activation AND a.tenant_id = p_tenant AND a.ended_at IS NULL);
  $fn$;
  REVOKE ALL ON FUNCTION identity.v2_store_review_state(uuid, uuid) FROM PUBLIC, jobguard_runtime, jobguard_infrastructure, jobguard_worker;
  GRANT EXECUTE ON FUNCTION identity.v2_store_review_state(uuid, uuid) TO jobguard_identity;
END $v2$;

COMMIT;
