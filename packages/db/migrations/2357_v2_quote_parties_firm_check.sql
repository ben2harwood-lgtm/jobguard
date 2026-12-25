-- V2-FL-SWEEP-2 (migration 2357). The definer sweep's second group: quote, parties and live-switch routines, probed
-- with two practice firms. Practice firms share one backing tenant, and these runtime-callable SECURITY DEFINER routines
-- look the job up by tenant only:
--   app.bind_job_parties                       bound parties onto another firm's draft job (with the caller's own command)
--   app.switch_job_live_v3                     told another firm's job from a missing one, and took its row lock
--   app.start_quote_from_review                told another firm's review from a missing one
--   app.prepare_final_review_extra             told another firm's live job from a missing one, and took its row lock
--   app.discard_draft_job                      looks the job up by tenant only after its command and authorization checks
--   app.record_quote_disposition (12 args)     lock the job by tenant only, then go on to the exact-authorization check
--   app.record_builder_attested_acceptance (16 args)
--   app.mon3_lock_activation                   locks the job by tenant only
-- Every app caller checks the firm first, so this is the database's own second lock.
-- Each routine keeps its current definition, owner, settings and grants (read with pg_get_functiondef); one job or review
-- lookup gains app.job's firm rule (app.v2_job_hidden, 2106). Another firm's job then reads exactly as a missing one.
-- The two LP3 wrappers used to carry on past a missing job; now a hidden or missing job stops at their job lock with
-- NOT_FOUND, so the two still answer alike.
BEGIN;

DO $v2$
DECLARE
  item record;
  definition text;
  hidden text;
  marker text;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  hidden := 'app.v2_job_hidden(p_tenant,p_job::text)';
  marker := ' -- V2-FL-SWEEP-2: app.job''s firm rule; another firm''s job reads as missing.' || chr(10);

  FOR item IN SELECT * FROM (VALUES
    ('app.bind_job_parties(uuid,uuid,uuid,integer,uuid,uuid,uuid,boolean,text,uuid,uuid)',
     ' SELECT * INTO j FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;',
     ' IF ' || hidden || ' THEN RAISE EXCEPTION ''NOT_FOUND'' USING ERRCODE=''P0002''; END IF;' || chr(10) ||
     ' SELECT * INTO j FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;'),
    ('app.switch_job_live_v3(uuid,uuid,uuid,uuid,uuid,integer,character,integer,uuid,uuid,uuid)',
     ' SELECT * INTO j FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;',
     ' IF ' || hidden || ' THEN RAISE EXCEPTION ''NOT_FOUND'' USING ERRCODE=''42501''; END IF;' || chr(10) ||
     ' SELECT * INTO j FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;'),
    ('app.start_quote_from_review(uuid,uuid,integer,uuid,uuid,uuid,uuid,text)',
     ' SELECT * INTO review FROM app.proposal_review WHERE tenant_id=p_tenant AND id=p_review AND job_id=p_job FOR UPDATE;',
     ' IF ' || hidden || ' THEN RAISE EXCEPTION ''REVIEW_REVISION_CONFLICT'' USING ERRCODE=''40001''; END IF;' || chr(10) ||
     ' SELECT * INTO review FROM app.proposal_review WHERE tenant_id=p_tenant AND id=p_review AND job_id=p_job FOR UPDATE;'),
    ('app.prepare_final_review_extra(uuid,uuid,uuid)',
     ' PERFORM 1 FROM app.job j JOIN app.job_commercial_track t ON(t.tenant_id,t.job_id)=(j.tenant_id,j.id)',
     ' IF ' || hidden || ' THEN RAISE EXCEPTION ''FORBIDDEN'' USING ERRCODE=''42501''; END IF;' || chr(10) ||
     ' PERFORM 1 FROM app.job j JOIN app.job_commercial_track t ON(t.tenant_id,t.job_id)=(j.tenant_id,j.id)'),
    ('app.discard_draft_job(uuid,uuid,integer,uuid,uuid,uuid)',
     ' SELECT * INTO j FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;',
     ' IF ' || hidden || ' THEN RAISE EXCEPTION ''DISCARD_DRAFT_REFUSED'' USING ERRCODE=''22023''; END IF;' || chr(10) ||
     ' SELECT * INTO j FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;'),
    ('app.record_quote_disposition(uuid,uuid,uuid,uuid,integer,character,integer,uuid,character varying,timestamp with time zone,uuid,uuid)',
     ' PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;',
     ' PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job AND NOT ' || hidden || ' FOR UPDATE;' || chr(10) ||
     ' IF NOT FOUND THEN RAISE EXCEPTION ''NOT_FOUND'' USING ERRCODE=''42501''; END IF;'),
    ('app.record_builder_attested_acceptance(uuid,uuid,uuid,uuid,uuid,integer,character,bigint,integer,uuid,character varying,character varying,timestamp with time zone,uuid,uuid,uuid)',
     ' PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;',
     ' PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job AND NOT ' || hidden || ' FOR UPDATE;' || chr(10) ||
     ' IF NOT FOUND THEN RAISE EXCEPTION ''NOT_FOUND'' USING ERRCODE=''42501''; END IF;'),
    ('app.mon3_lock_activation(uuid,text,uuid)',
     ' PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR UPDATE;',
     ' PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j AND NOT app.v2_job_hidden(t,j::text) FOR UPDATE;')
  ) AS x(signature, anchor, replacement)
  LOOP
    definition := pg_get_functiondef(item.signature::regprocedure);
    -- Safe to run twice: a routine that already carries the exact replacement once is left alone. The marker without
    -- it means the body changed since, so it fails rather than being skipped (outside review P2 on 2355's same rule).
    IF array_length(string_to_array(definition, marker || item.replacement), 1) = 2
       AND array_length(string_to_array(definition, '-- V2-FL-SWEEP-2:'), 1) = 2 THEN
      CONTINUE;
    END IF;
    IF strpos(definition, '-- V2-FL-SWEEP-2:') > 0 THEN
      RAISE EXCEPTION 'V2_FL_SWEEP_2_GUARD_CHANGED: %', item.signature;
    END IF;
    IF array_length(string_to_array(definition, item.anchor), 1) <> 2 THEN
      RAISE EXCEPTION 'V2_FL_SWEEP_2_ANCHOR_CHANGED: %', item.signature;
    END IF;
    EXECUTE replace(definition, item.anchor, marker || item.replacement);
  END LOOP;
END
$v2$;

COMMIT;
