-- Q154B CLOSED-JOB-ANSWER (migration 2272). A V2 owner could close a job after its Final Check completed and then
-- answer a revealed item or confirm it as extra work, though job-work-state-v1 says new completed-result use needs the
-- job open (under the job lock). Main's app.confirm_final_check_catch (0749) and app.record_final_check_disposition
-- (2270's V2 body) both lock the job row FOR UPDATE through final_check_builder(.., true), then return a stored replay.
-- Inside the V2 database only, this migration redefines both with those bodies and one added line straight after the
-- replay return: PERFORM app.ch4_require_open(t,j), which refuses JOB_WORK_CLOSED. So a true replay of an earlier
-- answer still returns its saved result, and a new answer on a closed job writes nothing. Signature, SECURITY DEFINER,
-- search_path, owner and grants stay main's (CREATE OR REPLACE keeps them). Parity test: "Q154B CLOSED-JOB-ANSWER" in
-- tools/v2/seed.integration.test.mjs. Main's databases: a no-op.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2103, 2145 and 2270 are applied, so the routines keep one owner.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

CREATE OR REPLACE FUNCTION app.record_final_check_disposition(t uuid,j uuid,d text,p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR t IS DISTINCT FROM app.current_tenant()
  -- LP6D_DIGEST: a digest that authenticates must be the bound actor; an unauthenticated one keeps the body's own refusal.
  OR coalesce((CASE WHEN d ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' THEN (SELECT membership_id FROM app.contractor_session(d::uuid)) ELSE (SELECT membership_id FROM app.authenticate_practice_session(d,app.current_tenant())) END),app.current_actor()) IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE actor record;prior app.command_receipt;proof app.final_check_reveal_proof;sig app.shadow_commercial_signal;l app.final_account_lock;cid uuid;ref uuid;kind text;
 answer text;resolved text;request_digest text;result jsonb;disposition uuid:=gen_random_uuid();event uuid:=gen_random_uuid();
BEGIN
 SELECT * INTO actor FROM app.final_check_builder(t,j,d,true);
 SELECT * INTO l FROM app.final_account_lock WHERE tenant_id=t AND job_id=j;
 IF NOT FOUND THEN RAISE EXCEPTION 'FINAL_ACCOUNT_LOCK_REQUIRED'; END IF;
 -- Authority and its locks precede subject parsing and replay.
 IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'INVALID_FINAL_CHECK_INPUT'; END IF;
 IF p->>'version' IS DISTINCT FROM 'final-check.disposition.v1' OR (SELECT count(*) FROM jsonb_object_keys(p))<>8
 OR NOT p ?& ARRAY['version','commandId','lockId','runId','signalId','expectedSignalRevision','answer','referenceId']
 OR jsonb_typeof(p->'version') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'commandId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'lockId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'runId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'signalId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'expectedSignalRevision') IS DISTINCT FROM 'number' OR jsonb_typeof(p->'answer') IS DISTINCT FROM 'string'
 OR jsonb_typeof(p->'referenceId') NOT IN('string','null')
 OR p->>'answer' IS NULL OR p->>'answer' NOT IN('already_included','in_original_scope','not_completed','not_chargeable','wrong_job_or_evidence')
 OR (p->>'expectedSignalRevision') !~ '^[0-9]+$' THEN RAISE EXCEPTION 'INVALID_FINAL_CHECK_INPUT'; END IF;
 cid:=(p->>'commandId')::uuid;answer:=p->>'answer';ref:=(p->>'referenceId')::uuid;
 IF cid IS NULL OR p->>'lockId' IS NULL OR p->>'runId' IS NULL OR p->>'signalId' IS NULL OR p->>'expectedSignalRevision' IS NULL
 OR (answer NOT IN('already_included','in_original_scope') AND ref IS NOT NULL) THEN RAISE EXCEPTION 'INVALID_FINAL_CHECK_INPUT'; END IF;
 request_digest:=app.final_lock_hash(jsonb_build_object('job',j,'actor',actor.member_id,'identity',actor.user_id,'payload',p));
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||cid::text,145));
 IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(d,t) a WHERE a.membership_id=actor.member_id AND a.identity_user_id=actor.user_id) THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT * INTO prior FROM app.command_receipt WHERE tenant_id=t AND command_id=cid;
 IF FOUND THEN IF prior.command_type<>'RecordFinalCheckDisposition' OR prior.request_hash<>request_digest OR prior.actor_membership_id<>actor.member_id THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;RETURN prior.result; END IF;
 PERFORM app.ch4_require_open(t,j);
 SELECT * INTO proof FROM app.final_check_reveal_proof WHERE tenant_id=t AND job_id=j AND run_id=(p->>'runId')::uuid AND signal_id=(p->>'signalId')::uuid AND lock_id=(p->>'lockId')::uuid;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM app.shadow_signal_classification WHERE tenant_id=t AND job_id=j AND run_id=proof.run_id AND signal_id=proof.signal_id AND outcome='reveal') THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT * INTO sig FROM app.shadow_commercial_signal WHERE tenant_id=t AND job_id=j AND id=proof.signal_id FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(d,t) a WHERE a.membership_id=actor.member_id AND a.identity_user_id=actor.user_id) THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF sig.state<>'revealed' OR sig.revision<>(p->>'expectedSignalRevision')::integer OR proof.signal_revision<>sig.revision THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 SELECT * INTO l FROM app.final_account_lock WHERE tenant_id=t AND job_id=j AND id=proof.lock_id;
 IF ref IS NOT NULL THEN
  IF l.snapshot->'baselineScopeItemIds' ? ref::text THEN kind:='baseline';
  ELSIF answer='already_included' AND EXISTS(SELECT 1 FROM jsonb_array_elements(l.snapshot->'lines') line WHERE line.value->>'id'=ref::text) THEN kind:='line';
  ELSE RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 END IF;
 resolved:=CASE WHEN answer IN('already_included','in_original_scope') AND ref IS NULL THEN 'attribution_disputed' ELSE answer END;
 INSERT INTO app.shadow_signal_disposition(tenant_id,job_id,id,run_id,signal_id,disposition) VALUES(t,j,disposition,proof.run_id,proof.signal_id,resolved);
 INSERT INTO app.final_check_disposition_binding(tenant_id,job_id,disposition_id,run_id,signal_id,lock_id,expected_signal_revision,command_id,actor_membership_id,identity_user_id,answer,selected_reference_id,selected_reference_kind,request_hash,audit_event_id)
 VALUES(t,j,disposition,proof.run_id,proof.signal_id,l.id,sig.revision,cid,actor.member_id,actor.user_id,answer,ref,kind,request_digest,event);
 UPDATE app.shadow_commercial_signal SET state=CASE WHEN resolved='attribution_disputed' THEN 'attribution_disputed' ELSE 'dismissed' END,revision=revision+1 WHERE tenant_id=t AND job_id=j AND id=sig.id;
 IF resolved='attribution_disputed' THEN INSERT INTO app.shadow_signal_ineligibility(tenant_id,job_id,id,signal_id,reason,source_ref) VALUES(t,j,gen_random_uuid(),sig.id,'attribution_disputed',disposition::text); END IF;
 result:=jsonb_build_object('dispositionId',disposition,'signalId',sig.id,'runId',proof.run_id,'lockId',l.id,'disposition',resolved);
 INSERT INTO app.command_receipt(tenant_id,command_id,command_type,semantic_key,request_hash,status,result,actor_membership_id,completed_at)
 VALUES(t,cid,'RecordFinalCheckDisposition',j::text||':'||proof.signal_id::text,request_digest,'succeeded',result,actor.member_id,clock_timestamp());
 PERFORM app.append_final_check_audit(event,'membership:'||actor.member_id::text,j,'final_check.disposition_recorded',jsonb_build_object('dispositionId',disposition,'signalId',sig.id,'commandId',cid,'runId',proof.run_id));
 RETURN result;
END;
END
$$;

CREATE OR REPLACE FUNCTION app.confirm_final_check_catch(t uuid,j uuid,d text,p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR t IS DISTINCT FROM app.current_tenant()
  -- LP6D_DIGEST: a digest that authenticates must be the bound actor; an unauthenticated one keeps the body's own refusal.
  OR coalesce((CASE WHEN d ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' THEN (SELECT membership_id FROM app.contractor_session(d::uuid)) ELSE (SELECT membership_id FROM app.authenticate_practice_session(d,app.current_tenant())) END),app.current_actor()) IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE actor record;prior app.command_receipt;proof app.final_check_reveal_proof;sig app.shadow_commercial_signal;l app.final_account_lock;cid uuid;
 request_digest text;out_result jsonb;disposition uuid:=gen_random_uuid();event uuid:=gen_random_uuid();scope uuid:=gen_random_uuid();label text;
BEGIN
 SELECT * INTO actor FROM app.final_check_builder(t,j,d,true);
 SELECT * INTO l FROM app.final_account_lock WHERE tenant_id=t AND job_id=j;
 IF NOT FOUND THEN RAISE EXCEPTION 'FINAL_ACCOUNT_LOCK_REQUIRED'; END IF;
 -- Authority and its locks precede subject parsing and replay (same order as record_final_check_disposition).
 IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR p->>'version' IS DISTINCT FROM 'final-check.catch.v1' OR (SELECT count(*) FROM jsonb_object_keys(p))<>6
 OR NOT p ?& ARRAY['version','commandId','lockId','runId','signalId','expectedSignalRevision']
 OR jsonb_typeof(p->'commandId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'lockId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'runId') IS DISTINCT FROM 'string'
 OR jsonb_typeof(p->'signalId') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'expectedSignalRevision') IS DISTINCT FROM 'number' OR (p->>'expectedSignalRevision') !~ '^[0-9]+$'
 THEN RAISE EXCEPTION 'INVALID_FINAL_CHECK_INPUT'; END IF;
 cid:=(p->>'commandId')::uuid;
 request_digest:=app.final_lock_hash(jsonb_build_object('job',j,'actor',actor.member_id,'identity',actor.user_id,'payload',p));
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||cid::text,145));
 IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(d,t) a WHERE a.membership_id=actor.member_id AND a.identity_user_id=actor.user_id) THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT * INTO prior FROM app.command_receipt WHERE tenant_id=t AND command_id=cid;
 IF FOUND THEN IF prior.command_type<>'ConfirmJobGuardCatch' OR prior.request_hash<>request_digest OR prior.actor_membership_id<>actor.member_id OR prior.status<>'succeeded' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;RETURN prior.result; END IF;
 PERFORM app.ch4_require_open(t,j);
 SELECT * INTO proof FROM app.final_check_reveal_proof WHERE tenant_id=t AND job_id=j AND run_id=(p->>'runId')::uuid AND signal_id=(p->>'signalId')::uuid AND lock_id=(p->>'lockId')::uuid;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM app.shadow_signal_classification WHERE tenant_id=t AND job_id=j AND run_id=proof.run_id AND signal_id=proof.signal_id AND outcome='reveal') THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT * INTO sig FROM app.shadow_commercial_signal WHERE tenant_id=t AND job_id=j AND id=proof.signal_id FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(d,t) a WHERE a.membership_id=actor.member_id AND a.identity_user_id=actor.user_id) THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF sig.state<>'revealed' OR sig.revision<>(p->>'expectedSignalRevision')::integer OR proof.signal_revision<>sig.revision THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 -- The extra-origin check requires the raising command's receipt in 'processing' with this exact semantic key; the variation id is the command id.
 INSERT INTO app.command_receipt(tenant_id,command_id,command_type,semantic_key,request_hash,status,actor_membership_id)
 VALUES(t,cid,'ConfirmJobGuardCatch','extra-origin:'||j::text||':'||cid::text,request_digest,'processing',actor.member_id);
 label:=left(proof.description,500);
 INSERT INTO app.scope_identity(id,tenant_id,job_id,state) VALUES(scope,t,j,'reserved');
 INSERT INTO app.variation(id,tenant_id,job_id,scope_item_id,existing_scope_item_id,lineage_parent_scope_item_id,capture_kind,capture_text,description,origin)
 VALUES(cid,t,j,scope,NULL,NULL,'text',left(proof.description,5000),label,'jobguard_catch');
 INSERT INTO app.extra_origin(tenant_id,job_id,variation_id,job_track,kind,command_id,raising_membership_id,raising_role,provenance,source_signal_id)
 VALUES(t,j,cid,'small_builder','jobguard_catch',cid,actor.member_id,'owner','command',sig.id);
 INSERT INTO app.shadow_signal_disposition(tenant_id,job_id,id,run_id,signal_id,disposition) VALUES(t,j,disposition,proof.run_id,proof.signal_id,'confirmed_extra');
 INSERT INTO app.final_check_disposition_binding(tenant_id,job_id,disposition_id,run_id,signal_id,lock_id,expected_signal_revision,command_id,actor_membership_id,identity_user_id,answer,selected_reference_id,selected_reference_kind,request_hash,audit_event_id)
 VALUES(t,j,disposition,proof.run_id,proof.signal_id,l.id,sig.revision,cid,actor.member_id,actor.user_id,'confirmed_extra',NULL,NULL,request_digest,event);
 UPDATE app.shadow_commercial_signal SET state='confirmed_extra',revision=revision+1 WHERE tenant_id=t AND job_id=j AND id=sig.id;
 out_result:=jsonb_build_object('dispositionId',disposition,'signalId',sig.id,'runId',proof.run_id,'lockId',l.id,'disposition','confirmed_extra','variationId',cid);
 UPDATE app.command_receipt SET status='succeeded',result=out_result,completed_at=clock_timestamp() WHERE tenant_id=t AND command_id=cid;
 PERFORM app.append_final_check_audit(event,'membership:'||actor.member_id::text,j,'final_check.catch_confirmed',jsonb_build_object('dispositionId',disposition,'signalId',sig.id,'commandId',cid,'runId',proof.run_id,'variationId',cid));
 RETURN out_result;
END;
END
$$;
END
$v2$;

COMMIT;
