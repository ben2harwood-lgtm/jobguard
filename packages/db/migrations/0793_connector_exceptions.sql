BEGIN;
-- EP-D6 (docs/planning/enterprise-r1-d6-connector-exceptions-plan.md rev 4, docs/contracts/connector-exceptions-v1.md):
-- one read of the connector exceptions an operator must explain and clear, and one finance-only acknowledgement.
--
-- Read: app.connector_exceptions(p_session). Tenant from the verified session; every subquery filters tenant_id=t
-- explicitly (connector.binding has a USING(true) policy for the owner, so RLS would not catch a missing filter).
-- Each list is computed only for a caller holding its unrevoked TENANT-WIDE role grant, else it is null:
--   sync and staged (work_order, materials_issue not yet promoted) -> owner or admin;
--   billing held, quarantine, refused or uncertain deliveries, cleared acks -> finance.
-- A caller with neither gets NOT_FOUND. 20 rows per list, exact counts and a `more` flag. No fixed client names.
--
-- Ack: app.connector_exception_ack(p_session, p_command, p_kind, p_target, p_reason). Authority FIRST (tenant-wide
-- finance grant, never membership.role, no job-live check; no grant -> NOT_FOUND whatever the target), then idempotency: same command + same payload replays, same command + other payload COMMAND_CONFLICT, a new command
-- then the target, which must be an exception now; a new command on an already-acked target (for a delivery: the same
-- problem and outbox updated_at) is ALREADY_CLEARED. The reason (1-500 characters) is never stored: the row and the audit event keep
-- its SHA-256 and length only (AGENTS.md 5.7). The audit event is sealed last, after every business lock.
--
-- Grants: runtime gets EXECUTE on the two definers only; no table privilege. Synthetic only (MODE_FORBIDDEN elsewhere).
-- Forward-fix only: acknowledgements are immutable operator history.

CREATE TABLE app.connector_exception_ack (
 tenant_id uuid NOT NULL REFERENCES control_plane.tenant(id),
 id uuid NOT NULL,
 command_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN('quarantine','delivery')),
 quarantine_id uuid,
 delivery_id uuid,
 -- A delivery ack is bound to the state it cleared: the problem and the outbox row's updated_at at the time. The list
 -- hides a delivery only while an ack matches its current state, so a later failure brings it back.
 cleared_problem text CHECK(cleared_problem IN('dead_letter','cancelled','outcome_unknown','executing_stuck','authorization_revoked','authorization_expired')),
 cleared_outbox_updated_at timestamptz,
 actor_membership_id uuid NOT NULL,
 reason_sha256 text NOT NULL CHECK(reason_sha256 ~ '^[a-f0-9]{64}$'),
 reason_length integer NOT NULL CHECK(reason_length BETWEEN 1 AND 500),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id),
 UNIQUE(tenant_id,command_id),
 UNIQUE(tenant_id,quarantine_id),
 UNIQUE(tenant_id,delivery_id,cleared_problem,cleared_outbox_updated_at),
 CHECK((kind='quarantine' AND quarantine_id IS NOT NULL AND delivery_id IS NULL AND cleared_problem IS NULL AND cleared_outbox_updated_at IS NULL)
    OR (kind='delivery' AND delivery_id IS NOT NULL AND quarantine_id IS NULL AND cleared_problem IS NOT NULL AND cleared_outbox_updated_at IS NOT NULL)),
 FOREIGN KEY(tenant_id,quarantine_id) REFERENCES app.billing_quarantine(tenant_id,id),
 FOREIGN KEY(tenant_id,delivery_id) REFERENCES app.billing_export_delivery(tenant_id,id),
 FOREIGN KEY(tenant_id,actor_membership_id) REFERENCES app.membership(tenant_id,id)
);
ALTER TABLE app.connector_exception_ack OWNER TO jobguard_migration;
ALTER TABLE app.connector_exception_ack ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.connector_exception_ack FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.connector_exception_ack FOR ALL TO jobguard_migration,jobguard_runtime
 USING (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid)
 WITH CHECK (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid);
REVOKE ALL ON app.connector_exception_ack FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure;
CREATE TRIGGER connector_exception_ack_immutable BEFORE UPDATE OR DELETE ON app.connector_exception_ack
 FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
CREATE TRIGGER connector_exception_ack_no_truncate BEFORE TRUNCATE ON app.connector_exception_ack
 FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();

-- The session's active member, or NULL. Same membership test as app.cb_authority, without its role column or job.
CREATE FUNCTION app.connector_exception_actor(p_session uuid) RETURNS uuid
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT m.id FROM app.contractor_session(p_session) x
  JOIN app.membership m ON (m.tenant_id,m.id,m.identity_user_id)=(x.tenant_id,x.membership_id,x.identity_user_id)
 WHERE x.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
  AND coalesce(app.contractor_member_active(m.id),false)
  AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
$$;
-- An unrevoked tenant-wide grant of one of the roles, in the current tenant.
CREATE FUNCTION app.connector_exception_grant(p_actor uuid, p_roles text[]) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT p_actor IS NOT NULL AND EXISTS(SELECT 1 FROM app.role_grant g
  WHERE g.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid AND g.membership_id=p_actor
   AND g.role=ANY(p_roles) AND g.scope_kind='tenant' AND g.scope_id=g.tenant_id
   AND NOT EXISTS(SELECT 1 FROM app.role_grant_revocation r WHERE (r.tenant_id,r.grant_id)=(g.tenant_id,g.id)))
$$;
ALTER FUNCTION app.connector_exception_actor(uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.connector_exception_grant(uuid,text[]) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.connector_exception_actor(uuid) FROM PUBLIC,jobguard_runtime,jobguard_connector,jobguard_infrastructure;
REVOKE ALL ON FUNCTION app.connector_exception_grant(uuid,text[]) FROM PUBLIC,jobguard_runtime,jobguard_connector,jobguard_infrastructure;

CREATE FUNCTION app.connector_exceptions(p_session uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; a uuid; ops boolean; fin boolean;
 lease constant interval:=interval '5 minutes'; v_sync jsonb; v_staged jsonb; v_held jsonb; v_quarantine jsonb; v_deliveries jsonb; v_cleared jsonb;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'MODE_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF t IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- Shared tenant grant lock (key 54, as 0549/0786) so a concurrent grant revocation cannot race the role checks.
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 a:=app.connector_exception_actor(p_session);
 ops:=app.connector_exception_grant(a,ARRAY['owner','admin']);
 fin:=app.connector_exception_grant(a,ARRAY['finance']);
 IF NOT (ops OR fin) THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;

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
  SELECT jsonb_build_object('count',(SELECT count(*) FROM app.connector_exception_ack WHERE tenant_id=t),
   'more',(SELECT count(*) FROM app.connector_exception_ack WHERE tenant_id=t)>20,'rows',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'ackId',k.id,'kind',k.kind,'target',coalesce(k.quarantine_id,k.delivery_id),'clearedProblem',k.cleared_problem,'actorMembershipId',k.actor_membership_id,'recordedAt',k.recorded_at)
    ORDER BY k.recorded_at DESC,k.id) FROM (SELECT * FROM app.connector_exception_ack WHERE tenant_id=t ORDER BY recorded_at DESC,id LIMIT 20) k),'[]'::jsonb)) INTO v_cleared;
 END IF;

 RETURN jsonb_build_object('version','connector-exceptions.v1','environment','synthetic_demo',
  'sync',v_sync,'staged',v_staged,'billingHeld',v_held,'quarantine',v_quarantine,'deliveries',v_deliveries,'cleared',v_cleared,
  'refusedIntake','not_recorded');
END $$;

CREATE FUNCTION app.connector_exception_ack(p_session uuid, p_command uuid, p_kind text, p_target uuid, p_reason text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; a uuid; h text; len integer;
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

ALTER FUNCTION app.connector_exceptions(uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.connector_exception_ack(uuid,uuid,text,uuid,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.connector_exceptions(uuid) FROM PUBLIC,jobguard_connector,jobguard_infrastructure;
REVOKE ALL ON FUNCTION app.connector_exception_ack(uuid,uuid,text,uuid,text) FROM PUBLIC,jobguard_connector,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.connector_exceptions(uuid) TO jobguard_runtime;
GRANT EXECUTE ON FUNCTION app.connector_exception_ack(uuid,uuid,text,uuid,text) TO jobguard_runtime;
COMMIT;
