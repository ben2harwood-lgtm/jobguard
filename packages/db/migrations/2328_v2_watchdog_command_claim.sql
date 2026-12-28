-- H1 PR-08 (RED firm): a watchdog command id claimed by one practice firm is refused to every other firm's stores too.
-- 0096's app.reserve_watchdog_command_id() is a SECURITY INVOKER insert trigger: it reads the id's claim in
-- app.watchdog_command_identity as the writing role. Since 2137 that table carries the restrictive v2_practice_firm
-- policy, so a runtime session of firm B can't see a claim of firm A in the shared practice tenant. The trigger then
-- read "not claimed" and let firm B store a row under firm A's command id: a second effect of one command id, which the
-- tenant-wide identity exists to refuse. (claimCommandIdentity was already safe: its insert conflicts on the primary key
-- and its hidden read then answers IDEMPOTENCY_CONFLICT.)
-- 2328 adds a SECURITY DEFINER helper that reads the claim as jobguard_migration, which tenant_isolation still binds
-- to the request's tenant but the runtime-only firm policy doesn't touch, and answers only a verdict: free, conflict,
-- own (this transaction made the claim) or earlier (this command's claim from an earlier transaction). It never
-- returns another firm's job id or command type. The trigger is re-installed with the same rules, asking the helper.
-- Outside the V2 database (and before 2137's practice-firm policy exists) this changes nothing.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_watchdog_command_claim(t uuid, cid uuid, kinds text[], jid uuid) RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app AS $f$
    SELECT CASE
      WHEN i.command_id IS NULL THEN 'free'
      WHEN NOT (i.command_type = ANY (kinds)) OR i.job_id IS DISTINCT FROM jid THEN 'conflict'
      WHEN i.claimed_xact = pg_current_xact_id() THEN 'own'
      ELSE 'earlier'
    END
    FROM (SELECT) AS one LEFT JOIN app.watchdog_command_identity i ON i.tenant_id = t AND i.command_id = cid
  $f$;
  ALTER FUNCTION app.v2_watchdog_command_claim(uuid, uuid, text[], uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_watchdog_command_claim(uuid, uuid, text[], uuid) FROM PUBLIC;
  -- The trigger runs as the writing role. Only runtime (and the owner) can read the claim table today (0096 grants),
  -- so only runtime gets EXECUTE; no other role could pass the old invoker read either.
  GRANT EXECUTE ON FUNCTION app.v2_watchdog_command_claim(uuid, uuid, text[], uuid) TO jobguard_runtime;

  -- 0096's body with the claim read through the helper; every rule is unchanged.
  CREATE OR REPLACE FUNCTION app.reserve_watchdog_command_id() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, app AS $f$
  DECLARE
    new_row jsonb := to_jsonb(NEW);
    cid uuid := (new_row->>TG_ARGV[1])::uuid;
    jid uuid := CASE WHEN TG_TABLE_NAME='command_receipt' THEN nullif(split_part(new_row->>'semantic_key',':',2),'')::uuid ELSE (new_row->>'job_id')::uuid END;
    claim text;
    present boolean;
  BEGIN
    IF cid IS NULL THEN RETURN NEW; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('watchdog-command-id:'||NEW.tenant_id::text||':'||cid::text,0))
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;
    -- H1 PR-08: read through the definer, so another practice firm's claim is seen (as a verdict only).
    claim := app.v2_watchdog_command_claim(NEW.tenant_id, cid, string_to_array(TG_ARGV[0],','), jid);
    IF claim = 'conflict' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;
    -- A row under a claim from an earlier transaction is a second effect, unless the store holds one row per id and
    -- that row is already there (a replay's idempotent insert). The claim is this firm's here: its job matched.
    IF claim = 'earlier' THEN
      IF TG_ARGV[2]='unique' THEN
        EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE tenant_id=$1 AND %I=$2)',TG_TABLE_SCHEMA,TG_TABLE_NAME,TG_ARGV[1]) INTO present USING NEW.tenant_id,cid;
      END IF;
      IF NOT coalesce(present,false) THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;
    END IF;
    RETURN NEW;
  END $f$;
  ALTER FUNCTION app.reserve_watchdog_command_id() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.reserve_watchdog_command_id() FROM PUBLIC, jobguard_runtime, jobguard_infrastructure;
END
$v2$;

COMMIT;
