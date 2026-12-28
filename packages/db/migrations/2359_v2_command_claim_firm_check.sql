-- V2-CMD-CLAIM (migration 2359). Practice firms share one backing tenant. app.begin_command, the runtime-callable
-- SECURITY DEFINER every command writer calls first, checks the tenant, the actor and the command type, but not the
-- firm: a command naming another firm's job could still be claimed (a receipt, and for approval commands a decision,
-- resolution and authorization naming that job). Every app caller checks the firm first, so this is the database's
-- own second lock, found in the definer sweep after FL-SWEEP-2 (2357).
-- One line is added after the actor and membership checks: a command whose subject is a job that app.job's firm rule
-- hides (app.v2_job_hidden, 2106) is refused FORBIDDEN, the answer an actor without the right membership gets.
-- A command naming a job that doesn't exist yet is unchanged (writers that create a job claim its command first), so
-- another firm's job and a missing one are not told apart only up to that refusal; the job id is a random UUID the
-- caller would already have to hold.
-- The routine keeps its current definition, owner (jobguard_command_writer), settings and grants (pg_get_functiondef);
-- its owner gains EXECUTE on app.v2_job_hidden. jobguard_command_writer has no members, so runtime does not get the
-- helper back (2320 took it away); the migration refuses to run if that ever changes.
BEGIN;

DO $v2$
DECLARE
  definition text;
  anchor text;
  line text;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members WHERE roleid = 'jobguard_command_writer'::regrole) THEN
    RAISE EXCEPTION 'V2_CMD_CLAIM_WRITER_HAS_MEMBERS';
  END IF;
  GRANT EXECUTE ON FUNCTION app.v2_job_hidden(uuid, text) TO jobguard_command_writer;

  anchor := ' SELECT * INTO reg FROM app.command_type_registry WHERE command_type=p_command_type AND version=p_version;';
  line := ' -- V2-CMD-CLAIM: app.job''s firm rule; a command never names another firm''s job.' || chr(10) ||
    ' IF (p_resource->>''subjectType'')=''job'' AND app.v2_job_hidden(t,p_resource->>''subjectRef'') THEN' || chr(10) ||
    '  RAISE EXCEPTION ''FORBIDDEN'' USING ERRCODE=''42501''; END IF;' || chr(10);
  definition := pg_get_functiondef('app.begin_command(text,uuid,text,text,jsonb,jsonb,jsonb)'::regprocedure);
  -- Safe to run twice: the routine is left alone once it carries the exact line, once, before its anchor. The marker
  -- without that line means the body changed since, so it fails rather than being skipped (as 2355 and 2357 do).
  IF array_length(string_to_array(definition, line || anchor), 1) = 2
     AND array_length(string_to_array(definition, '-- V2-CMD-CLAIM:'), 1) = 2 THEN
    RETURN;
  END IF;
  IF strpos(definition, '-- V2-CMD-CLAIM:') > 0 THEN
    RAISE EXCEPTION 'V2_CMD_CLAIM_GUARD_CHANGED';
  END IF;
  IF array_length(string_to_array(definition, anchor), 1) <> 2 THEN
    RAISE EXCEPTION 'V2_CMD_CLAIM_ANCHOR_CHANGED';
  END IF;
  EXECUTE replace(definition, anchor, line || anchor);
END
$v2$;

COMMIT;
