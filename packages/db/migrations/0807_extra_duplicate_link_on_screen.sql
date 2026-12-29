-- #1186 round-6 P2-3 (Enterprise R1 F, RED approval authority): link the duplicate group on screen, never a group changed since. Synthetic practice only;
-- Gate G1 stays closed.
-- app.xa_mark_duplicate links one extra to another and dismisses the duplicate's open request. Since 0790 a held price can be corrected, which replaces a
-- pending request with a new binding, so a tab still showing the old duplicate group could dismiss a replacement its user never saw.
--   * The one new writer, app.xa_mark_duplicate_group (command type MarkDuplicate, body mark-duplicate.v2 with groupId and fingerprint), is
--     app.xa_mark_duplicate (latest body 0749) plus one check: after app.xa_begin has taken the job's command locks, a candidate group with that id and
--     that fingerprint (app.final_lock_hash of its snapshot: each member's variation, rate-code and price-binding revisions, the same fingerprint a
--     "not duplicates" disposition is bound to since 0623) must still be unresolved (app.extra_duplicate_unresolved: not marked "not duplicates"
--     since) and hold both extras, or it is STALE_REVISION.
--   * The group is checked before the extras' states, so a group that changed and was then decided is STALE_REVISION, not INVALID_TRANSITION.
--   * app.xa_mark_duplicate is unchanged, so running app instances keep working during rollout; the practice screen moves to the new writer.
-- No new table, policy or grant on a table. app.lp5b_contractor_result already completes MarkDuplicate on its link row (0796 body), unchanged.
-- The writer is SECURITY DEFINER with the LP-6d prefix, owned by jobguard_migration, EXECUTE for jobguard_runtime only.
BEGIN;

CREATE FUNCTION app.xa_mark_duplicate_group(p_job uuid, p_duplicate uuid, p_canonical uuid, p_command uuid, p_actor uuid, p_link uuid, p_group uuid, p_fingerprint text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE lp5_result jsonb; v_tenant uuid; v_req app.extra_approval_request; v_latest text; v_n integer;
BEGIN
 v_tenant:=app.xa_begin(p_job,p_command,ARRAY['MarkDuplicate'],p_actor);
 IF app.xa_covers(p_actor,ARRAY['supervisor','surveyor','commercial_manager'],p_job,'job.read') IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 IF p_duplicate=p_canonical OR NOT EXISTS(SELECT 1 FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_duplicate) AND x.job_track='contractor')
  OR NOT EXISTS(SELECT 1 FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_canonical) AND x.job_track='contractor') THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- The group the person saw must still exist unchanged and hold both extras, checked under the job's command lock and before the states: a correction,
 -- revision or new price on any member since then is STALE_REVISION.
 IF p_group IS NULL OR coalesce(p_fingerprint,'') !~ '^[a-f0-9]{64}$' OR NOT EXISTS(SELECT 1 FROM app.extra_duplicate_unresolved(v_tenant,p_job) g
  WHERE g.group_id=p_group AND app.final_lock_hash(g.snapshot)=p_fingerprint
   AND g.snapshot @> jsonb_build_array(jsonb_build_object('extraId',p_duplicate)) AND g.snapshot @> jsonb_build_array(jsonb_build_object('extraId',p_canonical))) THEN
  RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 -- Read the effective state: an explicitly reversed duplicate fact no longer masks the prior state.
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_duplicate);
 IF v_latest IS NULL OR v_latest NOT IN('logged','awaiting_approval','approved','rejected') OR app.xa_latest_kind(v_tenant,p_job,p_canonical) IN('withdrawn','duplicate') THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
 INSERT INTO app.extra_duplicate_link(tenant_id,id,job_id,duplicate_id,canonical_id,kind,command_id,actor_membership_id) VALUES(v_tenant,p_link,p_job,p_duplicate,p_canonical,'link',p_command,p_actor);
 SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_duplicate ORDER BY q.request_revision DESC LIMIT 1;
 IF v_req.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id)) THEN
  SELECT count(*) INTO v_n FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id);
  INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,actor_kind,actor_membership_id,command_id)
  VALUES(v_tenant,pg_catalog.gen_random_uuid(),p_job,p_duplicate,v_req.id,'duplicate','member',p_actor,p_command);
  PERFORM app.xa_resolve_decision(v_tenant,v_req.id,v_n,'dismissed',p_actor);
 END IF;
 PERFORM app.xa_event(v_tenant,p_job,p_duplicate,'duplicate',NULL,NULL,p_command,p_actor);
 lp5_result:=jsonb_build_object('linkId',p_link,'variationId',p_duplicate); PERFORM app.lp5_bind_effect(p_command,NULL,'contractor_extra',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
END;
END
$$;
ALTER FUNCTION app.xa_mark_duplicate_group(uuid,uuid,uuid,uuid,uuid,uuid,uuid,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_mark_duplicate_group(uuid,uuid,uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC,jobguard_identity,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_mark_duplicate_group(uuid,uuid,uuid,uuid,uuid,uuid,uuid,text) TO jobguard_runtime;
COMMIT;
