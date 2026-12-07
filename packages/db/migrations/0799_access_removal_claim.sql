-- EP-C2 (Enterprise R1, workstream C): removing access with sessions and queued work open. Synthetic only; no gate opens.
-- Plan: docs/planning/enterprise-r1-c2-access-removal-plan.md (#1224 rev 4). Contract: docs/contracts/access-removal-v1.md.
-- Replaces app.claim_worker_action (0761) only: same signature, owner, ACL and config. Until now a queued action whose author
-- was SCIM-deactivated, removed or expired, or whose authorization was revoked, stayed pending for ever (the author lookup
-- returned before the expiry check), and a retryable client-approval send noticed lost authority only after its backoff.
-- Now, right after the status step and before the backoff: (1) a client-approval send runs app.xc_cancel_authority_loss
-- first, unchanged in effect; (2) one cancel with AUTHORIZATION_REVOKED and the existing 'authorization_revoked' worker audit
-- for a revoked or expired authorization (every type) or a revoked, expired or contractor-revoked author (every type but
-- client-approval sends). Everything after is unchanged. Forward-fix only.
BEGIN;
CREATE OR REPLACE FUNCTION app.claim_worker_action(p_action uuid,p_adapters text[]) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE item app.action_outbox; principal uuid; attempt_no integer; token uuid; saved_tenant text:=current_setting('app.tenant_id',true);
BEGIN
 IF NOT outbound_control.claims_enabled() THEN PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL; END IF;
 item:=app.lp10_lock_action(p_action);
 IF NOT (item.adapter=ANY(p_adapters)) OR p_adapters IS NULL THEN PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL; END IF;
 IF item.status NOT IN('pending','retryable','executing') THEN PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL; END IF;
 IF item.status='executing' THEN
  IF item.claimed_at<clock_timestamp()-interval '5 minutes' THEN
   UPDATE app.action_outbox SET status='outcome_unknown',updated_at=clock_timestamp() WHERE (tenant_id,id)=(item.tenant_id,item.id);
   UPDATE app.action_attempt SET outcome='outcome_unknown',finished_at=clock_timestamp(),error_code='lease_expired'
    WHERE tenant_id=item.tenant_id AND action_id=item.id AND outcome='started';
   PERFORM app.lp10_worker_audit(item,'outcome_unknown','{"reason":"stale_claim"}');
   PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true);
   RETURN '{"stale":true}'::jsonb;
  END IF;
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL; -- Never blindly deliver a lease-expired action again.
 END IF;
 -- C2 (0794) step 1: a client-approval send runs its own authority-loss check first, before any backoff. It cancels the send
 -- (and sibling links) with its own audit and returns NULL, exactly as it did after the backoff before.
 IF item.action_type='extra.client_approval_request.send' AND app.xc_cancel_authority_loss(item.id) THEN
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL;
 END IF;
 -- C2 (0794) step 2: work that can never run is cancelled at the next claim, before the backoff and the author lookup, so it
 -- cannot sit pending for ever. Every action type: a revoked authorization or a passed authorization expiry. Every type
 -- except client-approval sends (step 1 owns their member authority): the authorizing membership revoked, expired or
 -- contractor-revoked (SCIM, member removal, dark emergency, contractor revoke).
 IF EXISTS(SELECT 1 FROM app.action_authorization a WHERE(a.tenant_id,a.id)=(item.tenant_id,item.authorization_id) AND a.revoked_at IS NOT NULL)
  OR item.authorization_expires_at<=clock_timestamp()
  OR (item.action_type<>'extra.client_approval_request.send' AND EXISTS(SELECT 1 FROM app.action_authorization a
   JOIN app.membership m ON(m.tenant_id,m.id)=(a.tenant_id,a.actor_membership_id)
   WHERE(a.tenant_id,a.id)=(item.tenant_id,item.authorization_id)
   AND (m.revoked_at IS NOT NULL OR (m.expires_at IS NOT NULL AND m.expires_at<=clock_timestamp())
    OR EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE(r.tenant_id,r.membership_id)=(m.tenant_id,m.id)))))
 THEN
  UPDATE app.action_outbox SET status='cancelled',updated_at=clock_timestamp() WHERE(tenant_id,id)=(item.tenant_id,item.id);
  PERFORM app.lp10_worker_audit(item,'authorization_revoked');
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true);
  RETURN jsonb_build_object('refused',true,'code','AUTHORIZATION_REVOKED');
 END IF;
 IF item.next_attempt_at>clock_timestamp() THEN PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL; END IF;
 principal:=app.lp10_action_author(item);
 IF item.action_type='extra.client_approval_request.send' AND (app.xc_cancel_authority_loss(item.id) OR NOT app.lp6d_outbox_issuer_authority(item.id)) THEN principal:=NULL; END IF;
 IF principal IS NULL THEN
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL;
 END IF;
 IF NOT app.lp10_order_current(item) THEN
  UPDATE app.action_outbox SET status='cancelled',updated_at=clock_timestamp() WHERE (tenant_id,id)=(item.tenant_id,item.id);
  PERFORM app.lp10_worker_audit(item,'cancelled');
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true);
  RETURN jsonb_build_object('refused',true,'code','AUTHORIZATION_REVOKED');
 END IF;
 IF item.authorization_expires_at<=clock_timestamp() THEN
  UPDATE app.action_outbox SET status='cancelled',updated_at=clock_timestamp() WHERE (tenant_id,id)=(item.tenant_id,item.id);
  PERFORM app.lp10_worker_audit(item,'authorization_revoked');
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true);
 RETURN jsonb_build_object('refused',true,'code','AUTHORIZATION_REVOKED');
 END IF;
 PERFORM app.bind_worker_action(p_action);
 IF item.action_type='extra.client_approval_request.send'
  AND coalesce((app.lp6d_mon8_feature_decision(principal,'approval_chains','new_work')->>'executable')::boolean,false) IS NOT TRUE THEN
  UPDATE app.action_outbox SET status='cancelled',updated_at=clock_timestamp() WHERE (tenant_id,id)=(item.tenant_id,item.id);
  PERFORM app.lp10_worker_audit(item,'entitlement_lost');
  PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true); RETURN NULL;
 END IF;
 SELECT coalesce(max(a.attempt_number),0)+1 INTO attempt_no FROM app.action_attempt a
 WHERE a.tenant_id=item.tenant_id AND a.action_id=item.id;
 token:=gen_random_uuid();
 UPDATE app.action_outbox SET status='executing',claimed_at=clock_timestamp(),updated_at=clock_timestamp() WHERE (tenant_id,id)=(item.tenant_id,item.id);
 INSERT INTO app.action_attempt(id,tenant_id,action_id,attempt_number,outcome) VALUES(token,item.tenant_id,item.id,attempt_no,'started');
 PERFORM app.lp10_worker_audit(item,'claimed');
 PERFORM set_config('app.tenant_id',coalesce(saved_tenant,''),true);
 RETURN jsonb_build_object('action',to_jsonb(item),'attempt',attempt_no,'token',token);
END $$;

ALTER FUNCTION app.claim_worker_action(uuid,text[]) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.claim_worker_action(uuid,text[]) FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure,jobguard_worker;
GRANT EXECUTE ON FUNCTION app.claim_worker_action(uuid,text[]) TO jobguard_worker;
COMMIT;
