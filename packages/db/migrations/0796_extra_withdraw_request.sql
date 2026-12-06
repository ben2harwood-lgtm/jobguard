-- #1186 round-6 P1 (Enterprise R1): withdraw the request on screen, never a newer one. Synthetic practice only; Gate G1 stays closed.
-- app.xa_withdraw withdraws the extra's LATEST request. Since 0790 a held price can be corrected, which replaces a pending request with a new one, so a
-- second tab still showing the old request could withdraw a replacement its user never saw.
--   * The one new writer, app.xa_withdraw_request (command type WithdrawExtra, body withdraw-extra.v1 with requestId), is app.xa_withdraw (latest body
--     0787) plus one check: the request named must still be the extra's latest, read after app.xa_begin has taken the job's command locks, or it is
--     STALE_REVISION. A logged extra with no request yet names none; one submitted meanwhile is stale too.
--   * The request is checked before the extra's state, so a tab showing a request since replaced and decided is STALE_REVISION, not ALREADY_DECIDED.
--   * app.lp5b_contractor_result (latest body 0787) gains one condition: withdrawing a logged extra, which writes only its withdrawn event, completes
--     on that event (this command, job, actor, extra and reason, written in this transaction). Before, such a withdrawal was rolled back.
--   * app.xa_withdraw is unchanged, so running app instances keep working during rollout; the practice screen moves to the new writer.
-- Grants: jobguard_command_writer gains SELECT on app.extra_event under one LP-11 bound policy, for the completion check only.
-- The writer is SECURITY DEFINER with the LP-6d prefix, owned by jobguard_migration, EXECUTE for jobguard_runtime only.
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
 SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation ORDER BY q.request_revision DESC LIMIT 1;
 -- The request the person saw (none for a logged extra) must still be the latest, checked before the state: a correction or a revision since then is STALE_REVISION, even once decided.
 IF v_req.id IS DISTINCT FROM p_request THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_variation);
 -- Withdrawing is withdrawing the request: once it is approved the extra stays approved (so an approve that wins a race is the one effect).
 IF v_latest IS NULL OR v_latest NOT IN('logged','awaiting_approval') THEN RAISE EXCEPTION 'ALREADY_DECIDED' USING ERRCODE='23514'; END IF;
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

-- The command-completion check (app.lp5b_contractor_result, owned by jobguard_command_writer) reads the withdrawn event its own transaction wrote
-- (the 0787 pattern), bound to the request's tenant (LP-11), never to the caller-settable app.tenant_id.
GRANT SELECT ON app.extra_event TO jobguard_command_writer;
CREATE POLICY lp5b_command_read ON app.extra_event FOR SELECT TO jobguard_command_writer
 USING (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid);

-- Receipt completion (latest body 0787; one condition is new): a WithdrawExtra of a logged extra completes on its own withdrawn event.
CREATE OR REPLACE FUNCTION app.lp5b_contractor_result(p_command uuid,p_outcome jsonb) RETURNS jsonb
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
 c app.command_lifecycle_claim; r app.command_receipt; v jsonb; value jsonb; j uuid; typ text;
BEGIN
 SELECT * INTO c FROM app.command_lifecycle_claim WHERE tenant_id=t AND command_id=p_command;
 SELECT * INTO r FROM app.command_receipt WHERE tenant_id=t AND command_id=p_command;
 IF c.command_id IS NULL OR c.transaction_id IS DISTINCT FROM pg_current_xact_id() THEN
  RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514'; END IF;
 j:=(c.resource->>'subjectRef')::uuid; typ:=r.command_type;
 v:=(c.significant_input->'input');
 IF typ='CloseAbandonedSiteVisit' THEN
  SELECT jsonb_build_object('answerId',a.id) INTO value
   FROM app.site_visit s JOIN app.closeout_answer a
    ON(a.tenant_id,a.job_id,a.site_visit_id,a.membership_id)=(s.tenant_id,s.job_id,s.id,s.membership_id)
   WHERE s.tenant_id=t AND s.id=(c.effect_ref->>'visitId')::uuid AND s.job_id=j
    AND a.command_id=p_command AND a.answer='no' AND a.server_recorded_at=s.completed_at
    AND a.xmin::text=pg_current_xact_id()::text;
 ELSIF typ IN('StartSiteVisit','CompleteSiteVisit') THEN
  IF typ='StartSiteVisit' THEN
   SELECT jsonb_build_object('visitId',id,'startedAt',to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) INTO value
    FROM app.site_visit WHERE tenant_id=t AND id=(c.effect_ref->>'visitId')::uuid
     AND job_id=j AND membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text;
  ELSE
   SELECT jsonb_build_object('visitId',s.id,'completedAt',to_char(s.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'closeoutAnswer',a.answer) INTO value FROM app.site_visit s JOIN app.closeout_answer a
     ON(a.tenant_id,a.job_id,a.site_visit_id,a.membership_id)=(s.tenant_id,s.job_id,s.id,s.membership_id)
    WHERE s.tenant_id=t AND s.id=(c.effect_ref->>'visitId')::uuid AND s.job_id=j
     AND s.membership_id=c.actor_membership_id AND a.command_id=p_command AND a.answer=(v->>'closeoutAnswer')
     AND a.server_recorded_at=s.completed_at AND a.xmin::text=pg_current_xact_id()::text;
  END IF;
 ELSIF typ='DecideExtraEntitlement' AND (v ? 'content') THEN
  IF (c.effect_ref ? 'result') AND EXISTS(SELECT 1 FROM app.extra_entitlement_decision d WHERE d.tenant_id=t AND d.command_id=p_command AND d.job_id=j
    AND d.actor_membership_id=c.actor_membership_id AND d.variation_id=(v->'content'->>'extraId')::uuid AND d.binding_id=(v->'content'->>'bindingId')::uuid
    AND d.work_order_revision_id=(v->'content'->>'workOrderRevisionId')::uuid AND d.outcome=(v->'content'->>'outcome') AND d.reason_code=(v->'content'->>'reasonCode')
    AND d.rationale_sha256=(v->'content'->>'rationale') AND d.decision_number=(v->'content'->>'expectedDecisionNumber')::integer+1 AND d.xmin::text=pg_current_xact_id()::text) THEN
   value:=(c.effect_ref->'result');
  END IF;
 ELSIF (v ? 'content') THEN
  -- effect_ref comes only from the checked xa routine's internally constructed
  -- return expression. It is not a runtime-submitted result or JSON hint.
  IF (c.effect_ref ? 'result') AND (
   EXISTS(SELECT 1 FROM app.extra_approval_request WHERE tenant_id=t AND command_id=p_command AND job_id=j AND submitter_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_approval_revision_binding WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_approval_outcome WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_approval_step_fact WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_client_link_closure WHERE tenant_id=t AND command_id=p_command AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_duplicate_link WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   -- 0791: withdrawing a logged extra (no request yet) writes only its withdrawn event; it must be this command's, for the extra and reason claimed.
   OR (typ='WithdrawExtra' AND EXISTS(SELECT 1 FROM app.extra_event WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id
    AND variation_id=(v->'content'->>'extraId')::uuid AND kind='withdrawn' AND reason_code=(v->'content'->>'reasonCode') AND xmin::text=pg_current_xact_id()::text))) THEN
   value:=(c.effect_ref->'result');
  END IF;
 ELSIF typ IN('LogSiteExtra','RecordOfficeExtra','RecordClientInstruction','ConfirmPrompt') AND (v ? 'grantId') THEN
  SELECT jsonb_build_object('variationId',o.variation_id) INTO value FROM app.extra_origin o JOIN app.variation x
   ON(x.tenant_id,x.job_id,x.id)=(o.tenant_id,o.job_id,o.variation_id)
   WHERE o.tenant_id=t AND o.job_id=j AND o.raising_membership_id=c.actor_membership_id
    AND o.command_type=typ AND o.raising_grant_id=(v->>'grantId')::uuid
    AND x.description=(v->>'description') AND x.capture_text=(v->>'note')
    AND ((o.command_id=p_command AND o.xmin::text=pg_current_xact_id()::text)
     OR (o.client_capture_id=(v->>'clientCaptureId')::uuid AND EXISTS(
      SELECT 1 FROM app.command_receipt prior LEFT JOIN app.command_lifecycle_claim old ON(old.tenant_id,old.command_id)=(prior.tenant_id,prior.command_id)
      WHERE prior.tenant_id=t AND prior.command_id=o.command_id AND prior.command_type=typ AND prior.actor_membership_id=c.actor_membership_id
       AND prior.status='succeeded' AND ((old.significant_input->'input')=v OR (old.command_id IS NULL
        AND prior.request_hash=encode(sha256(convert_to((c.significant_input->>'legacyJson'),'UTF8')),'hex'))))));
 ELSIF typ='MarkDuplicate' THEN
  SELECT jsonb_build_object('linkId',id,'variationId',duplicate_id) INTO value FROM app.extra_duplicate_link
   WHERE tenant_id=t AND job_id=j AND command_id=p_command AND actor_membership_id=c.actor_membership_id
    AND kind='link' AND duplicate_id=(v->>'duplicateId')::uuid AND canonical_id=(v->>'canonicalId')::uuid
    AND xmin::text=pg_current_xact_id()::text;
 ELSIF typ='RecordClientInstruction' THEN
  SELECT jsonb_build_object('linkId',id,'variationId',variation_id) INTO value FROM app.extra_order_line_link
   WHERE tenant_id=t AND job_id=j AND command_id=p_command AND actor_membership_id=c.actor_membership_id
    AND variation_id=(v->>'variationId')::uuid AND work_order_id=(v->>'workOrderId')::uuid
    AND revision_id=(v->>'revisionId')::uuid AND scope_item_id=(v->>'scopeItemId')::uuid AND xmin::text=pg_current_xact_id()::text;
 ELSIF typ='UnlinkDuplicate' THEN
  SELECT jsonb_build_object('unlinkId',id,'linkId',reverses_link_id,'variationId',duplicate_id,'revision',(v->>'expectedRevision')::integer+1) INTO value
   FROM app.extra_duplicate_link WHERE tenant_id=t AND job_id=j AND command_id=p_command AND actor_membership_id=c.actor_membership_id
    AND kind='unlink' AND reverses_link_id=(v->>'linkId')::uuid AND reason_code=(v->>'reasonCode') AND xmin::text=pg_current_xact_id()::text;
 END IF;
 IF value IS NULL THEN RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514'; END IF;
 RETURN value;
END $$;

ALTER FUNCTION app.xa_withdraw_request(uuid,uuid,uuid,uuid,text,uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_withdraw_request(uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC,jobguard_identity,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_withdraw_request(uuid,uuid,uuid,uuid,text,uuid) TO jobguard_runtime;
COMMIT;
