-- v2-after: 2273_v2_deployment
-- P1b pilot identity (migration 2274). A V2- and pilot-gated relaxation of 0111's fictional-only identity rules:
-- - real email addresses (stored lower-case, trimmed and NFC) are accepted only while app.v2_is_pilot() is true;
-- - the identity environment 'pilot_no_charge' (the API's JOBGUARD_ENV for pilot) is accepted only in pilot;
-- - challenge delivery_state gains 'provider_accepted' (P3 hands the code to the provider), only in pilot;
-- - invitations gain issuer_kind ('member' | 'pilot_operator') and the 'owner' role, and an 'owner' invitation
--   must be a pilot_operator one. 2275 makes app.v2_pilot_invite_first_owner the only writer of pilot_operator.
-- Rehearsal keeps every 0111 rule: the pilot-aware trigger below refuses real addresses, pilot environments and
-- provider_accepted whenever the deployment marker is absent or says rehearsal.
BEGIN;

DO $v2$
DECLARE
  relation regclass;
  shape constant text := $shape$email::text = lower(btrim(email::text)) AND email::text IS NFC NORMALIZED
    AND email::text ~ '^[^@[:space:]]+@[^@[:space:]]+$'$shape$;
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;

  -- Email shape for every identity address. The fictional '.invalid' suffix moves to the pilot-aware trigger.
  FOREACH relation IN ARRAY ARRAY['identity.user_email', 'identity.invitation', 'identity.challenge']::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', relation, split_part(relation::text, '.', 2) || '_email_check');
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = relation AND conname = 'v2_pilot_email_shape') THEN
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT v2_pilot_email_shape CHECK (%s)', relation, shape);
    END IF;
  END LOOP;

  -- Identity environment: the fictional demo, or the pilot's own mode (pilot only, enforced by the trigger).
  FOREACH relation IN ARRAY ARRAY['identity.invitation', 'identity.challenge', 'identity.session']::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', relation, split_part(relation::text, '.', 2) || '_environment_check');
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = relation AND conname = 'v2_pilot_environment') THEN
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT v2_pilot_environment CHECK (environment::text IN (''synthetic_demo'', ''pilot_no_charge''))', relation);
    END IF;
  END LOOP;

  ALTER TABLE identity.challenge DROP CONSTRAINT IF EXISTS challenge_delivery_state_check;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'identity.challenge'::regclass AND conname = 'v2_pilot_delivery_state') THEN
    ALTER TABLE identity.challenge ADD CONSTRAINT v2_pilot_delivery_state
      CHECK (delivery_state::text IN ('pending', 'fixture_delivered', 'outcome_unknown', 'provider_accepted'));
  END IF;

  -- Who issued an invitation. A member invitation keeps 0111's issuer; only a pilot operator invitation has none,
  -- and it is always a pilot 'owner' invitation. Every other routine still writes 'member' (the default) and so can
  -- never issue 'owner' (plan check 1).
  ALTER TABLE identity.invitation ADD COLUMN IF NOT EXISTS issuer_kind varchar(20) NOT NULL DEFAULT 'member';
  ALTER TABLE identity.invitation ALTER COLUMN issuer_user_id DROP NOT NULL;
  ALTER TABLE identity.invitation DROP CONSTRAINT IF EXISTS invitation_role_check;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'identity.invitation'::regclass AND conname = 'v2_pilot_invitation_issuer') THEN
    ALTER TABLE identity.invitation ADD CONSTRAINT v2_pilot_invitation_issuer CHECK (
      (issuer_kind::text = 'member' AND issuer_user_id IS NOT NULL
        AND role::text IN ('admin', 'estimator', 'foreman', 'operative', 'finance', 'read_only'))
      OR (issuer_kind::text = 'pilot_operator' AND issuer_user_id IS NULL AND role::text = 'owner'
        AND environment::text = 'pilot_no_charge'));
  END IF;

  -- Pilot-only values are refused unless this database is marked pilot. SECURITY DEFINER so the identity login,
  -- which has no USAGE on schema app, can still be checked against the marker.
  CREATE OR REPLACE FUNCTION identity.v2_pilot_identity_row() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE r jsonb := to_jsonb(NEW);
  BEGIN
    IF app.v2_is_pilot() THEN RETURN NEW; END IF;
    IF r ? 'email' AND (r->>'email') NOT LIKE '%.invalid' THEN
      RAISE EXCEPTION 'V2_PILOT_ONLY_REAL_EMAIL' USING ERRCODE = '23514';
    END IF;
    IF r ? 'environment' AND (r->>'environment') <> 'synthetic_demo' THEN
      RAISE EXCEPTION 'V2_PILOT_ONLY_ENVIRONMENT' USING ERRCODE = '23514';
    END IF;
    IF r ? 'delivery_state' AND (r->>'delivery_state') = 'provider_accepted' THEN
      RAISE EXCEPTION 'V2_PILOT_ONLY_DELIVERY_STATE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $fn$;
  ALTER FUNCTION identity.v2_pilot_identity_row() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION identity.v2_pilot_identity_row() FROM PUBLIC;

  FOREACH relation IN ARRAY ARRAY['identity.user_email', 'identity.invitation', 'identity.challenge', 'identity.session']::regclass[] LOOP
    IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = relation AND tgname = 'v2_pilot_identity_row') THEN
      EXECUTE format('CREATE TRIGGER v2_pilot_identity_row BEFORE INSERT OR UPDATE ON %s
        FOR EACH ROW EXECUTE FUNCTION identity.v2_pilot_identity_row()', relation);
    END IF;
  END LOOP;
END $v2$;

COMMIT;
