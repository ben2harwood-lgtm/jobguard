-- #1186 round-6 P1 (Enterprise R1): withdraw the request on screen, never a newer one. Synthetic practice only; Gate G1 stays closed.
-- app.xa_withdraw withdraws the extra's LATEST request. Since 0790 a held price can be corrected, which replaces a pending request with a new one, so a
-- second tab still showing the old request could withdraw a replacement its user never saw.
--   * The one new writer, app.xa_withdraw_request (command type WithdrawExtra, body withdraw-extra.v1 with requestId), is app.xa_withdraw (latest body
--     0787) plus one check: the request named must still be the extra's latest, read after app.xa_begin has taken the job's command locks, or it is
--     STALE_REVISION. A logged extra with no request yet names none; one submitted meanwhile is stale too.
--   * app.xa_withdraw is unchanged, so running app instances keep working during rollout; the practice screen moves to the new writer.
-- Grants: the writer is SECURITY DEFINER with the LP-6d prefix, owned by jobguard_migration, EXECUTE for jobguard_runtime only.
BEGIN;

CREATE FUNCTION app.xa_withdraw_request(p_job uuid, p_variation uuid, p_command uuid, p_actor uuid, p_reason text, p_request uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE lp5_result jsonb; v_tenant uuid; v_req app.extra_approval_request; v_latest text; v_open boolean; v_n integer;
BEGIN
 v_tenant:=app.xa_begin(p_job,p_command,ARRAY['WithdrawExtra'],p_actor);
 IF NOT EXISTS(SELECT 1 FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_variation) AND x.job_track='contractor' AND x.provenance='command') THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- ENT-5 Q11, 4 Nov: covered supervisor, surveyor or commercial manager before final outcome.
 IF app.xa_covers(p_actor,ARRAY['supervisor','surveyor','commercial_manager'],p_job,'job.read') IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 IF p_reason IS NULL OR p_reason NOT IN('not_done','raised_in_error','resident_cancelled','already_on_order','included_in_rate') THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_variation);
 -- Withdrawing is withdrawing the request: once it is approved the extra stays approved (so an approve that wins a race is the one effect).
 IF v_latest IS NULL OR v_latest NOT IN('logged','awaiting_approval') THEN RAISE EXCEPTION 'ALREADY_DECIDED' USING ERRCODE='23514'; END IF;
 SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation ORDER BY q.request_revision DESC LIMIT 1;
 -- The request the person saw (none for a logged extra) must still be the latest: a correction or a revision since then is STALE_REVISION.
 IF v_req.id IS DISTINCT FROM p_request THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 v_open:=v_req.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id));
 IF v_open THEN
  SELECT count(*) INTO v_n FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id);
  INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,reason_code,actor_kind,actor_membership_id,command_id)
  VALUES(v_tenant,pg_catalog.gen_random_uuid(),p_job,p_variation,v_req.id,'withdrawn',p_reason,'member',p_actor,p_command);
  PERFORM app.xa_resolve_decision(v_tenant,v_req.id,v_n,'dismissed',p_actor);
 END IF;
 PERFORM app.xa_event(v_tenant,p_job,p_variation,'withdrawn',NULL,p_reason,p_command,p_actor);
 lp5_result:=jsonb_build_object('variationId',p_variation,'state','withdrawn','requestId',v_req.id); PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
END;
END
$$;

ALTER FUNCTION app.xa_withdraw_request(uuid,uuid,uuid,uuid,text,uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_withdraw_request(uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC,jobguard_identity,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_withdraw_request(uuid,uuid,uuid,uuid,text,uuid) TO jobguard_runtime;
COMMIT;
