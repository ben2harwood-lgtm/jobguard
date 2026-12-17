-- D6/D6b follow-up (Neon r5 LATER on #1215; follow-ups/jobguard-1221-later-2026-12-05.md): the connector exceptions
-- definers read the tenant as nullif(current_setting('app.tenant_id',true),'')::uuid, so a malformed app.tenant_id
-- raised 22P02 (invalid input syntax) instead of the routines' own NOT_FOUND / nothing answer. They now read it through
-- app.connector_exception_tenant(), which returns NULL unless the setting is a valid uuid (pg_input_is_valid, as 0786
-- does). Each routine already treats a NULL tenant as NOT_FOUND (the reads and acks) or as no rows (the actor and grant
-- helpers). Same signatures, owners, search paths and ACLs; nothing else in the bodies changes. Forward fix only.
BEGIN;

CREATE FUNCTION app.connector_exception_tenant() RETURNS uuid
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT CASE WHEN pg_input_is_valid(current_setting('app.tenant_id',true),'uuid') THEN current_setting('app.tenant_id',true)::uuid END
$$;
ALTER FUNCTION app.connector_exception_tenant() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.connector_exception_tenant() FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.connector_exception_actor(p_session uuid) RETURNS uuid
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT m.id FROM app.contractor_session(p_session) x
  JOIN app.membership m ON (m.tenant_id,m.id,m.identity_user_id)=(x.tenant_id,x.membership_id,x.identity_user_id)
 WHERE x.tenant_id=app.connector_exception_tenant()
  AND coalesce(app.contractor_member_active(m.id),false)
  AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
$$;

CREATE OR REPLACE FUNCTION app.connector_exception_grant(p_actor uuid, p_roles text[]) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT p_actor IS NOT NULL AND EXISTS(SELECT 1 FROM app.role_grant g
  WHERE g.tenant_id=app.connector_exception_tenant() AND g.membership_id=p_actor
   AND g.role=ANY(p_roles) AND g.scope_kind='tenant' AND g.scope_id=g.tenant_id
   AND NOT EXISTS(SELECT 1 FROM app.role_grant_revocation r WHERE (r.tenant_id,r.grant_id)=(g.tenant_id,g.id)))
$$;

CREATE OR REPLACE FUNCTION app.connector_exceptions(p_session uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=app.connector_exception_tenant(); a uuid; ops boolean; fin boolean;
 lease constant interval:=interval '5 minutes'; v_sync jsonb; v_staged jsonb; v_held jsonb; v_quarantine jsonb; v_deliveries jsonb; v_cleared jsonb;
 v_refused jsonb; v_inbound jsonb; since timestamptz;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'MODE_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF t IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- Shared tenant grant lock (key 54, as 0549/0786) so a concurrent grant revocation cannot race the role checks.
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 a:=app.connector_exception_actor(p_session);
 ops:=app.connector_exception_grant(a,ARRAY['owner','admin']);
 fin:=app.connector_exception_grant(a,ARRAY['finance']);
 IF NOT (ops OR fin) THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- The refused intake window: the last 7 UTC days, today included.
 since:=(((clock_timestamp() AT TIME ZONE 'UTC')::date-6)::timestamp AT TIME ZONE 'UTC');

 IF ops THEN
  SELECT jsonb_build_object('count',(SELECT count(*) FROM connector.binding WHERE tenant_id=t),'more',(SELECT count(*) FROM connector.binding WHERE tenant_id=t)>20,
   'rows',coalesce(jsonb_agg(r ORDER BY r->>'namespace'),'[]'::jsonb)) INTO v_sync FROM (
   SELECT jsonb_build_object('bindingId',b.id,'namespace',b.namespace,'expiresAt',b.expires_at,'revokedAt',b.revoked_at,
    'lastEvent',(SELECT jsonb_build_object('eventId',e.event_id,'kind',e.kind,'receivedAt',e.received_at) FROM connector.input_event e
      WHERE e.tenant_id=t AND e.binding_id=b.id ORDER BY e.received_at DESC,e.event_id DESC LIMIT 1)) r
   FROM connector.binding b WHERE b.tenant_id=t ORDER BY b.namespace LIMIT 20) x;
  WITH open AS (SELECT e.* FROM connector.input_event e WHERE e.tenant_id=t AND e.kind IN('work_order','materials_issue')
    AND NOT EXISTS(SELECT 1 FROM app.connector_promotion p WHERE (p.tenant_id,p.namespace,p.event_id)=(t,e.namespace,e.event_id)))
  SELECT jsonb_build_object('count',(SELECT count(*) FROM open),'more',(SELECT count(*) FROM open)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'bindingId',o.binding_id,'namespace',o.namespace,'eventId',o.event_id,'kind',o.kind,'subject',o.subject,'revision',o.revision,'receivedAt',o.received_at)
    ORDER BY o.received_at,o.namespace,o.event_id) FROM (SELECT * FROM open ORDER BY received_at,namespace,event_id LIMIT 20) o),'[]'::jsonb)) INTO v_staged;
  WITH open AS (SELECT r.* FROM connector.intake_refusal r WHERE r.tenant_id=t AND r.received_at>=since),
   over AS (SELECT o.* FROM connector.intake_refusal_overflow o WHERE o.tenant_id=t AND o.day>=(since AT TIME ZONE 'UTC')::date)
  SELECT jsonb_build_object('count',(SELECT count(*) FROM open),'more',(SELECT count(*) FROM open)>20,
   'overflow',coalesce((SELECT jsonb_agg(jsonb_build_object('bindingId',v.binding_id,'day',to_char(v.day,'YYYY-MM-DD'),'reason',v.reason,'count',v.count)
     ORDER BY v.day DESC,v.binding_id,v.reason) FROM (SELECT * FROM over ORDER BY day DESC,binding_id,reason LIMIT 20) v),'[]'::jsonb),
   'rows',coalesce((SELECT jsonb_agg(jsonb_build_object('bindingId',o.binding_id,'transport',o.transport,'reason',o.reason,'eventId',o.event_id,'receivedAt',o.received_at)
     ORDER BY o.received_at DESC,o.id) FROM (SELECT * FROM open ORDER BY received_at DESC,id LIMIT 20) o),'[]'::jsonb)) INTO v_refused;
 END IF;

 IF fin THEN
  WITH open AS (SELECT e.* FROM connector.input_event e WHERE e.tenant_id=t AND e.kind='billing_status'
    AND NOT EXISTS(SELECT 1 FROM app.connector_promotion p WHERE (p.tenant_id,p.namespace,p.event_id)=(t,e.namespace,e.event_id)))
  SELECT jsonb_build_object('count',(SELECT count(*) FROM open),'more',(SELECT count(*) FROM open)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'bindingId',o.binding_id,'namespace',o.namespace,'eventId',o.event_id,'status',o.payload->>'status','receivedAt',o.received_at,'hold','BILLING_COMPOSITION_REQUIRED')
    ORDER BY o.received_at,o.namespace,o.event_id) FROM (SELECT * FROM open ORDER BY received_at,namespace,event_id LIMIT 20) o),'[]'::jsonb)) INTO v_held;
  WITH open AS (SELECT q.* FROM app.billing_quarantine q WHERE q.tenant_id=t
    AND NOT EXISTS(SELECT 1 FROM app.connector_exception_ack k WHERE (k.tenant_id,k.quarantine_id)=(t,q.id)))
  SELECT jsonb_build_object('count',(SELECT count(*) FROM open),'more',(SELECT count(*) FROM open)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'quarantineId',o.id,'jobId',o.job_id,'contractId',o.client_contract_id,'factId',o.fact_id,'reason',o.reason,'recordedAt',o.server_recorded_at)
    ORDER BY o.server_recorded_at,o.id) FROM (SELECT * FROM open ORDER BY server_recorded_at,id LIMIT 20) o),'[]'::jsonb)) INTO v_quarantine;
  WITH open AS (SELECT x.* FROM (SELECT d.id,d.job_id,d.batch_id,o.status,
     CASE WHEN o.status IN('outcome_unknown','executing') THEN 'reconcile' ELSE 'approve_again' END next_step,
     CASE WHEN o.status IN('dead_letter','cancelled','outcome_unknown') THEN o.status
      WHEN o.status='executing' THEN 'executing_stuck'
      WHEN z.revoked_at IS NOT NULL THEN 'authorization_revoked' ELSE 'authorization_expired' END problem,
     o.updated_at
    FROM app.billing_export_delivery d
    JOIN app.action_outbox o ON (o.tenant_id,o.id)=(d.tenant_id,d.outbox_action_id)
    JOIN app.action_authorization z ON (z.tenant_id,z.id)=(o.tenant_id,o.authorization_id)
    -- Keep this predicate in step with step 3 of app.connector_exception_ack.
    WHERE d.tenant_id=t AND (o.status IN('dead_letter','cancelled','outcome_unknown')
      OR (o.status='executing' AND o.claimed_at<clock_timestamp()-lease)
      OR (o.status IN('pending','retryable') AND (z.revoked_at IS NOT NULL OR z.expires_at<=clock_timestamp() OR o.authorization_expires_at<=clock_timestamp())))) x
    WHERE NOT EXISTS(SELECT 1 FROM app.connector_exception_ack k WHERE k.tenant_id=t AND k.delivery_id=x.id
      AND k.cleared_problem=x.problem AND k.cleared_outbox_updated_at=x.updated_at))
  SELECT jsonb_build_object('count',(SELECT count(*) FROM open),'more',(SELECT count(*) FROM open)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'deliveryId',o.id,'jobId',o.job_id,'batchId',o.batch_id,'status',o.status,'problem',o.problem,'nextStep',o.next_step,'updatedAt',o.updated_at)
    ORDER BY o.updated_at,o.id) FROM (SELECT * FROM open ORDER BY updated_at,id LIMIT 20) o),'[]'::jsonb)) INTO v_deliveries;
  -- Keep this predicate in step with step 3 of app.connector_exception_ack_inbound.
  WITH open AS (SELECT e.* FROM connector.input_event e WHERE e.tenant_id=t AND e.kind='export_delivery' AND e.payload->>'outcome'='rejected'
    AND NOT EXISTS(SELECT 1 FROM app.connector_exception_ack k WHERE k.tenant_id=t AND k.input_namespace=e.namespace AND k.input_event_id=e.event_id))
  SELECT jsonb_build_object('count',(SELECT count(*) FROM open),'more',(SELECT count(*) FROM open)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'bindingId',o.binding_id,'namespace',o.namespace,'eventId',o.event_id,'subject',o.subject,'revision',o.revision,'receivedAt',o.received_at)
    ORDER BY o.received_at DESC,o.namespace,o.event_id) FROM (SELECT * FROM open ORDER BY received_at DESC,namespace,event_id LIMIT 20) o),'[]'::jsonb)) INTO v_inbound;
  SELECT jsonb_build_object('count',(SELECT count(*) FROM app.connector_exception_ack WHERE tenant_id=t),
   'more',(SELECT count(*) FROM app.connector_exception_ack WHERE tenant_id=t)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'ackId',k.id,'kind',k.kind,'target',coalesce(k.quarantine_id,k.delivery_id),'namespace',k.input_namespace,'eventId',k.input_event_id,
    'clearedProblem',k.cleared_problem,'actorMembershipId',k.actor_membership_id,'recordedAt',k.recorded_at)
    ORDER BY k.recorded_at DESC,k.id) FROM (SELECT * FROM app.connector_exception_ack WHERE tenant_id=t ORDER BY recorded_at DESC,id LIMIT 20) k),'[]'::jsonb)) INTO v_cleared;
 END IF;

 RETURN jsonb_build_object('version','connector-exceptions.v2','environment','synthetic_demo',
  'sync',v_sync,'staged',v_staged,'billingHeld',v_held,'quarantine',v_quarantine,'deliveries',v_deliveries,'cleared',v_cleared,
  'refusedIntake',v_refused,'inboundRejected',v_inbound);
END $$;

CREATE OR REPLACE FUNCTION app.connector_exception_ack(p_session uuid, p_command uuid, p_kind text, p_target uuid, p_reason text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=app.connector_exception_tenant(); a uuid; h text; len integer;
 prior app.connector_exception_ack; ack_id uuid; recorded timestamptz; v_problem text; v_updated timestamptz;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'MODE_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF t IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- 1. Authority before any target lookup: no grant reads the same for every target.
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 a:=app.connector_exception_actor(p_session);
 IF NOT app.connector_exception_grant(a,ARRAY['finance']) THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 IF p_command IS NULL OR p_target IS NULL OR p_kind IS NULL OR p_kind NOT IN('quarantine','delivery') OR p_reason IS NULL THEN RAISE EXCEPTION 'INVALID_COMMAND'; END IF;
 len:=char_length(p_reason);
 IF len NOT BETWEEN 1 AND 500 OR btrim(p_reason)='' THEN RAISE EXCEPTION 'INVALID_COMMAND'; END IF;
 h:=encode(sha256(convert_to(p_reason,'UTF8')),'hex');
 -- One acknowledgement writer per company at a time; released at commit.
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':connector_exception_ack',0));
 -- 2. Idempotency before the target: a reused command id with any other payload is COMMAND_CONFLICT, even when that
 --    payload's target does not exist (AGENTS.md 5.4).
 SELECT * INTO prior FROM app.connector_exception_ack k WHERE k.tenant_id=t AND k.command_id=p_command;
 IF FOUND THEN
  IF prior.kind<>p_kind OR coalesce(prior.quarantine_id,prior.delivery_id)<>p_target OR prior.reason_sha256<>h OR prior.actor_membership_id<>a
  THEN RAISE EXCEPTION 'COMMAND_CONFLICT'; END IF;
  RETURN jsonb_build_object('version','connector-exception-ack.v1','ackId',prior.id,'kind',prior.kind,'target',p_target,'recordedAt',prior.recorded_at,'replayed',true);
 END IF;
 -- 3. The target, in this company only, and it must be an exception NOW. A delivery must match the same predicate as
 --    the deliveries list in app.connector_exceptions (keep the two in step), so a healthy pending, retrying, fresh
 --    executing or succeeded delivery can never be pre-acknowledged. Its current problem and outbox updated_at are
 --    recorded, so the ack clears only this state.
 IF p_kind='quarantine' THEN
  IF NOT EXISTS(SELECT 1 FROM app.billing_quarantine q WHERE q.tenant_id=t AND q.id=p_target) THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 ELSE
  SELECT CASE WHEN o.status IN('dead_letter','cancelled','outcome_unknown') THEN o.status WHEN o.status='executing' THEN 'executing_stuck'
    WHEN z.revoked_at IS NOT NULL THEN 'authorization_revoked' ELSE 'authorization_expired' END, o.updated_at
   INTO v_problem, v_updated
   FROM app.billing_export_delivery d
   JOIN app.action_outbox o ON (o.tenant_id,o.id)=(d.tenant_id,d.outbox_action_id)
   JOIN app.action_authorization z ON (z.tenant_id,z.id)=(o.tenant_id,o.authorization_id)
   WHERE d.tenant_id=t AND d.id=p_target AND (o.status IN('dead_letter','cancelled','outcome_unknown')
     OR (o.status='executing' AND o.claimed_at<clock_timestamp()-interval '5 minutes')
     OR (o.status IN('pending','retryable') AND (z.revoked_at IS NOT NULL OR z.expires_at<=clock_timestamp() OR o.authorization_expires_at<=clock_timestamp())));
  IF v_problem IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM app.connector_exception_ack k WHERE k.tenant_id=t
   AND ((p_kind='quarantine' AND k.quarantine_id=p_target)
     OR (p_kind='delivery' AND k.delivery_id=p_target AND k.cleared_problem=v_problem AND k.cleared_outbox_updated_at=v_updated)))
 THEN RAISE EXCEPTION 'ALREADY_CLEARED'; END IF;
 ack_id:=gen_random_uuid();
 INSERT INTO app.connector_exception_ack(tenant_id,id,command_id,kind,quarantine_id,delivery_id,cleared_problem,cleared_outbox_updated_at,actor_membership_id,reason_sha256,reason_length)
  VALUES(t,ack_id,p_command,p_kind,CASE WHEN p_kind='quarantine' THEN p_target END,CASE WHEN p_kind='delivery' THEN p_target END,v_problem,v_updated,a,h,len)
  RETURNING recorded_at INTO recorded;
 -- 4. Audit last: references are strings, the reason only a hash.
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'version','audit.v1','actorRef','membership:'||a::text,
  'eventType','connector.exception_acknowledged','subjectType','connector-exception','subjectRef',ack_id::text,
  'payload',jsonb_build_object('references',jsonb_build_object('commandId',p_command::text,'kind',p_kind,'target',p_target::text,'reasonLength',len::text,'clearedProblem',coalesce(v_problem,'none')),
   'hashes',jsonb_build_object('reason',h)))),'checked_operation');
 RETURN jsonb_build_object('version','connector-exception-ack.v1','ackId',ack_id,'kind',p_kind,'target',p_target,'recordedAt',recorded,'replayed',false);
END $$;

CREATE OR REPLACE FUNCTION app.connector_exception_ack_inbound(p_session uuid, p_command uuid, p_namespace text, p_event_id text, p_reason text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=app.connector_exception_tenant(); a uuid; h text; len integer;
 prior app.connector_exception_ack; ack_id uuid; recorded timestamptz;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'MODE_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF t IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- 1. Authority before any target lookup: no grant reads the same for every target.
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 a:=app.connector_exception_actor(p_session);
 IF NOT app.connector_exception_grant(a,ARRAY['finance']) THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 IF p_command IS NULL OR p_namespace IS NULL OR p_event_id IS NULL OR p_reason IS NULL
  OR p_namespace !~ '^fixture:[a-z0-9_-]{1,112}$' OR p_event_id !~ '^fixture:[a-z0-9_-]{1,112}$' THEN RAISE EXCEPTION 'INVALID_COMMAND'; END IF;
 len:=char_length(p_reason);
 IF len NOT BETWEEN 1 AND 500 OR btrim(p_reason)='' THEN RAISE EXCEPTION 'INVALID_COMMAND'; END IF;
 h:=encode(sha256(convert_to(p_reason,'UTF8')),'hex');
 -- The same per-company writer lock as app.connector_exception_ack, so command ids stay unique across both.
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':connector_exception_ack',0));
 -- 2. Idempotency before the target (AGENTS.md 5.4).
 SELECT * INTO prior FROM app.connector_exception_ack k WHERE k.tenant_id=t AND k.command_id=p_command;
 IF FOUND THEN
  IF prior.kind<>'inbound_rejection' OR prior.input_namespace<>p_namespace OR prior.input_event_id<>p_event_id
   OR prior.reason_sha256<>h OR prior.actor_membership_id<>a
  THEN RAISE EXCEPTION 'COMMAND_CONFLICT'; END IF;
  RETURN jsonb_build_object('version','connector-exception-inbound-ack.v1','ackId',prior.id,'namespace',p_namespace,'eventId',p_event_id,'recordedAt',prior.recorded_at,'replayed',true);
 END IF;
 -- 3. The target, in this company only, and only a REJECTED inbound delivery report (same predicate as the list).
 IF NOT EXISTS(SELECT 1 FROM connector.input_event e WHERE e.tenant_id=t AND e.namespace=p_namespace AND e.event_id=p_event_id
   AND e.kind='export_delivery' AND e.payload->>'outcome'='rejected') THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 IF EXISTS(SELECT 1 FROM app.connector_exception_ack k WHERE k.tenant_id=t AND k.input_namespace=p_namespace AND k.input_event_id=p_event_id)
 THEN RAISE EXCEPTION 'ALREADY_CLEARED'; END IF;
 ack_id:=gen_random_uuid();
 INSERT INTO app.connector_exception_ack(tenant_id,id,command_id,kind,input_namespace,input_event_id,actor_membership_id,reason_sha256,reason_length)
  VALUES(t,ack_id,p_command,'inbound_rejection',p_namespace,p_event_id,a,h,len)
  RETURNING recorded_at INTO recorded;
 -- 4. Audit last: references are strings, the reason only a hash.
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'version','audit.v1','actorRef','membership:'||a::text,
  'eventType','connector.exception_acknowledged','subjectType','connector-exception','subjectRef',ack_id::text,
  'payload',jsonb_build_object('references',jsonb_build_object('commandId',p_command::text,'kind','inbound_rejection','namespace',p_namespace,'eventId',p_event_id,
   'reasonLength',len::text,'clearedProblem','none'),'hashes',jsonb_build_object('reason',h)))),'checked_operation');
 RETURN jsonb_build_object('version','connector-exception-inbound-ack.v1','ackId',ack_id,'namespace',p_namespace,'eventId',p_event_id,'recordedAt',recorded,'replayed',false);
END $$;

COMMIT;
