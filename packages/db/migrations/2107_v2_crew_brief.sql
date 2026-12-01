BEGIN;

DO $v2$
DECLARE
  unclaimed boolean := false;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  -- The first D4 schema kept the command id on the brief and had no receipts, so a brief it made has no claim here
  -- and its command id could be reused on another job (desktop P1 on d6945276). The brief's own command id must have
  -- the receipt: a later unchanged command's receipt for the same revision doesn't claim it (desktop P1 on 1893d481). That schema only ran on throwaway
  -- local stacks, so stop rather than guess the claims: rebuild the stack. Checked before the role change, because
  -- row security would hide the rows from the migration role.
  IF to_regclass('app.v2_crew_brief') IS NOT NULL THEN
    IF to_regclass('app.v2_crew_brief_command') IS NULL THEN
      EXECUTE 'SELECT EXISTS (SELECT FROM app.v2_crew_brief)' INTO unclaimed;
    ELSE
      EXECUTE 'SELECT EXISTS (SELECT FROM app.v2_crew_brief b WHERE NOT EXISTS (SELECT FROM app.v2_crew_brief_command c
        WHERE (c.tenant_id, c.job_id, c.command_id) = (b.tenant_id, b.job_id, b.command_id)))'
        INTO unclaimed;
    END IF;
    IF unclaimed THEN
      RAISE EXCEPTION 'v2_crew_brief: a brief has no command receipt (made before 2107); rebuild the local V2 stack';
    END IF;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- One unpriced brief per trade; the highest revision is the current brief.
  CREATE TABLE IF NOT EXISTS app.v2_crew_brief (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    trade varchar(100) NOT NULL CHECK (btrim(trade) <> ''),
    expected_version integer NOT NULL CHECK (expected_version BETWEEN 0 AND 2147483646),
    command_id uuid NOT NULL,
    quote_revision_id uuid NOT NULL,
    access_window varchar(200) NOT NULL CHECK (btrim(access_window) <> ''),
    content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, trade, expected_version),
    UNIQUE (tenant_id, job_id, command_id),
    FOREIGN KEY (tenant_id, job_id, quote_revision_id)
      REFERENCES app.v2_work_plan (tenant_id, job_id, quote_revision_id)
  );

  -- The site photos the builder picked for that brief revision, in order.
  CREATE TABLE IF NOT EXISTS app.v2_crew_brief_photo (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    trade varchar(100) NOT NULL,
    expected_version integer NOT NULL,
    position integer NOT NULL CHECK (position BETWEEN 1 AND 20),
    evidence_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, job_id, trade, expected_version, position),
    UNIQUE (tenant_id, job_id, trade, expected_version, evidence_id),
    FOREIGN KEY (tenant_id, job_id, trade, expected_version)
      REFERENCES app.v2_crew_brief (tenant_id, job_id, trade, expected_version),
    FOREIGN KEY (tenant_id, job_id, evidence_id)
      REFERENCES app.evidence_object (tenant_id, job_id, id)
  );

  -- One receipt per generate command, including one that found the current brief unchanged.
  CREATE TABLE IF NOT EXISTS app.v2_crew_brief_command (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    command_id uuid NOT NULL,
    trade varchar(100) NOT NULL,
    expected_version integer NOT NULL CHECK (expected_version BETWEEN 0 AND 2147483646),
    access_window varchar(200) NOT NULL,
    photo_ids uuid[] NOT NULL CHECK (cardinality(photo_ids) <= 20),
    brief_version integer NOT NULL,
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, command_id),
    -- A command id is claimed once in the tenant, whatever job it names, so a retry against another job conflicts
    -- instead of making a second brief there (desktop Codex P1 on 0148f108).
    CONSTRAINT v2_crew_brief_command_once UNIQUE (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id, trade, brief_version)
      REFERENCES app.v2_crew_brief (tenant_id, job_id, trade, expected_version)
  );

  -- A rehearsal database made by the earlier D4 migration already has the receipt table, so CREATE TABLE IF NOT
  -- EXISTS skips the claim above. Add it here (desktop P1 on b6568469). The unique index is built over every row,
  -- whatever row security hides from this role, so a command id that already names two jobs stops the upgrade.
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_crew_brief_command'::regclass
      AND conname = 'v2_crew_brief_command_once') THEN
    ALTER TABLE app.v2_crew_brief_command
      ADD CONSTRAINT v2_crew_brief_command_once UNIQUE (tenant_id, command_id);
  END IF;

  ALTER TABLE app.v2_crew_brief ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_brief FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_brief_photo ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_brief_photo FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_brief_command ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_brief_command FORCE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS v2_crew_brief_runtime ON app.v2_crew_brief;
  CREATE POLICY v2_crew_brief_runtime ON app.v2_crew_brief TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_crew_brief.tenant_id, v2_crew_brief.job_id)
    ));

  DROP POLICY IF EXISTS v2_crew_brief_photo_runtime ON app.v2_crew_brief_photo;
  CREATE POLICY v2_crew_brief_photo_runtime ON app.v2_crew_brief_photo TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_crew_brief_photo.tenant_id, v2_crew_brief_photo.job_id)
    ));

  DROP POLICY IF EXISTS v2_crew_brief_command_runtime ON app.v2_crew_brief_command;
  CREATE POLICY v2_crew_brief_command_runtime ON app.v2_crew_brief_command TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_crew_brief_command.tenant_id, v2_crew_brief_command.job_id)
    ));

  REVOKE ALL ON app.v2_crew_brief, app.v2_crew_brief_photo, app.v2_crew_brief_command FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_crew_brief, app.v2_crew_brief_photo, app.v2_crew_brief_command TO jobguard_runtime;
END
$v2$;
COMMIT;
