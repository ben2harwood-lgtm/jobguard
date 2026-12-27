-- Pilot speed (migration 2390). Two rules that ask "is this the firm's own job?" listed every job the firm has, and
-- the jobs imported from those, to answer for one job: app.job_proof_authority (0734, last set by 2222), behind the
-- final account's proof answer, and app.final_check_read_authority (0732), behind Final Check. In the shared practice
-- tenant that is a walk past every firm's jobs, about 80 ms, four times over for each finished job on Today.
-- Each now looks at the one job first. The firm's own jobs are the walk's first step, so a job found that way was always
-- in its answer; only when the job isn't found does the walk run, exactly as before, for a job brought in part-way.
-- Same answers, same refusals: every other line of both bodies, their owner, grants and settings stay as they are.
-- v2-after: 2222_v2_close_out_authority
-- Main: no-op. Tests: "Job owner" in tools/v2/seed.integration.test.mjs.
BEGIN;
DO $v2$
DECLARE
  target record;
  body text;
  definition text;
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2222.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  FOR target IN SELECT * FROM (VALUES
    ('app.job_proof_authority(uuid,boolean)'::regprocedure, 'WITH RECURSIVE owned_job(id) AS (',
     'SELECT EXISTS(SELECT 1 FROM owned_job WHERE id=j) INTO owned;'),
    ('app.final_check_read_authority(uuid,uuid,text,boolean)'::regprocedure, 'WITH RECURSIVE owned_jobs AS (',
     'SELECT EXISTS(SELECT 1 FROM owned_jobs WHERE id=j) INTO owned;')
  ) AS rule(routine, walk, answer)
  LOOP
    SELECT prosrc INTO body FROM pg_proc WHERE oid = target.routine;
    CONTINUE WHEN position('owned:=EXISTS(SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=d);' IN body) > 0;
    IF array_length(string_to_array(body, target.walk), 1) <> 2 OR array_length(string_to_array(body, target.answer), 1) <> 2 THEN
      RAISE EXCEPTION '2390: % is not the rule this migration was written for', target.routine;
    END IF;
    definition := pg_get_functiondef(target.routine);
    definition := replace(definition, target.walk,
      'owned:=EXISTS(SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=d);' || E'\n IF NOT owned THEN\n ' || target.walk);
    definition := replace(definition, target.answer, target.answer || E'\n END IF;');
    EXECUTE definition;
  END LOOP;
END
$v2$;
COMMIT;
