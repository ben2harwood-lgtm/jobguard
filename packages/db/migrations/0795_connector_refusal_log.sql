BEGIN;
-- EP-D6b (docs/planning/enterprise-r1-d6b-refused-intake-plan.md rev 2): a refused intake log and rejected inbound
-- delivery reports on the connector exceptions screen. Synthetic only.
--
-- Log: connector.intake_refusal (one row per refused attempt, at most 200 per binding per UTC day) and
-- connector.intake_refusal_overflow (exact counts above the cap). No body bytes, no free text: a closed reason, the
-- event id only after the signature was verified, and the body's SHA-256 and length only after verification.
-- Writers: connector.note_refusal (jobguard_connector, push bindings) and connector.machine_note_refusal
-- (jobguard_machine, machine connections). Each re-checks the server's own token against the stored hash; a wrong
-- token or unknown binding records nothing. A revoked, disconnected or expired binding with a matching token is
-- recorded as CONNECTION_INACTIVE. The log has its own LP-11 scope (control_plane.lp11_connector_refusal_scope +
-- connector.lp11_refusal_tenant), so no policy on connector.input_event or connector.binding changes.
--
-- Read: app.connector_exceptions is replaced in place and returns connector-exceptions.v2 (refusedIntake for owner or
-- tenant-wide admin; inboundRejected for finance). Ack: app.connector_exception_ack_inbound acknowledges one rejected
-- inbound export_delivery by (namespace, event_id); the 0793 ack and its contract are unchanged.
-- Forward-fix only: refusal rows and acknowledgements are immutable operator history.

CREATE UNLOGGED TABLE control_plane.lp11_connector_refusal_scope (
 transaction_id xid8 NOT NULL,
 binding_id uuid NOT NULL,
 tenant_id uuid NOT NULL,
 login name NOT NULL,
 PRIMARY KEY(transaction_id,binding_id)
);
ALTER TABLE control_plane.lp11_connector_refusal_scope OWNER TO jobguard_migration;
REVOKE ALL ON control_plane.lp11_connector_refusal_scope FROM PUBLIC;

-- The binding's tenant, only for a scope row written by this transaction and login, and never against a bound tenant.
CREATE FUNCTION connector.lp11_refusal_tenant(binding uuid) RETURNS uuid
 LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.tenant_id FROM control_plane.lp11_connector_refusal_scope s
 WHERE s.transaction_id=pg_current_xact_id_if_assigned() AND s.login=session_user AND s.binding_id=binding
  AND coalesce(app.lp11_policy_tenant(),s.tenant_id)=s.tenant_id
$$;
ALTER FUNCTION connector.lp11_refusal_tenant(uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION connector.lp11_refusal_tenant(uuid) FROM PUBLIC;

CREATE TABLE connector.intake_refusal (
 tenant_id uuid NOT NULL,
 id uuid NOT NULL,
 binding_id uuid NOT NULL,
 transport text NOT NULL CHECK(transport IN('push_webhook','push_api','machine')),
 reason text NOT NULL CHECK(reason IN('SIGNATURE_INVALID','AUTHORITY_MISMATCH','MALFORMED_BODY','SCHEMA_INVALID','CAPABILITY_NOT_LISTED','CONNECTION_INACTIVE','INTAKE_REFUSED')),
 event_id text CHECK(event_id ~ '^fixture:[a-z0-9_-]{1,112}$'),
 body_sha256 text CHECK(body_sha256 ~ '^[a-f0-9]{64}$'),
 body_bytes integer CHECK(body_bytes BETWEEN 0 AND 1048576),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,binding_id) REFERENCES connector.binding(tenant_id,id)
);
CREATE INDEX intake_refusal_binding_day ON connector.intake_refusal(tenant_id,binding_id,received_at);
CREATE TABLE connector.intake_refusal_overflow (
 tenant_id uuid NOT NULL,
 binding_id uuid NOT NULL,
 day date NOT NULL,
 reason text NOT NULL CHECK(reason IN('SIGNATURE_INVALID','AUTHORITY_MISMATCH','MALFORMED_BODY','SCHEMA_INVALID','CAPABILITY_NOT_LISTED','CONNECTION_INACTIVE','INTAKE_REFUSED')),
 count bigint NOT NULL CHECK(count>0),
 PRIMARY KEY(tenant_id,binding_id,day,reason),
 FOREIGN KEY(tenant_id,binding_id) REFERENCES connector.binding(tenant_id,id)
);
ALTER TABLE connector.intake_refusal OWNER TO jobguard_migration;
ALTER TABLE connector.intake_refusal_overflow OWNER TO jobguard_migration;
ALTER TABLE connector.intake_refusal ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector.intake_refusal FORCE ROW LEVEL SECURITY;
ALTER TABLE connector.intake_refusal_overflow ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector.intake_refusal_overflow FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_refusal ON connector.intake_refusal FOR ALL TO jobguard_migration
 USING (tenant_id=coalesce(app.lp11_policy_tenant(),connector.lp11_refusal_tenant(binding_id)))
 WITH CHECK (tenant_id=coalesce(app.lp11_policy_tenant(),connector.lp11_refusal_tenant(binding_id)));
CREATE POLICY tenant_refusal ON connector.intake_refusal_overflow FOR ALL TO jobguard_migration
 USING (tenant_id=coalesce(app.lp11_policy_tenant(),connector.lp11_refusal_tenant(binding_id)))
 WITH CHECK (tenant_id=coalesce(app.lp11_policy_tenant(),connector.lp11_refusal_tenant(binding_id)));
REVOKE ALL ON connector.intake_refusal, connector.intake_refusal_overflow FROM PUBLIC,jobguard_runtime,jobguard_connector,jobguard_machine,jobguard_infrastructure,jobguard_identity,jobguard_worker;
CREATE TRIGGER intake_refusal_immutable BEFORE UPDATE OR DELETE ON connector.intake_refusal
 FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
CREATE TRIGGER intake_refusal_no_truncate BEFORE TRUNCATE ON connector.intake_refusal
 FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
CREATE TRIGGER intake_refusal_overflow_no_delete BEFORE DELETE ON connector.intake_refusal_overflow
 FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
CREATE TRIGGER intake_refusal_overflow_no_truncate BEFORE TRUNCATE ON connector.intake_refusal_overflow
 FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();

-- Shared body of both writers, after the caller has authenticated the binding and decided `inactive`. Owner-only.
CREATE FUNCTION connector.record_refusal(b connector.binding, inactive boolean, record jsonb, machine boolean) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE v_reason text:=record->>'reason'; v_transport text:=record->>'transport'; v_limit integer;
 v_day date:=(clock_timestamp() AT TIME ZONE 'UTC')::date; v_used integer;
BEGIN
 v_limit:=CASE WHEN machine THEN 1048576 ELSE 16384 END;
 IF record IS NULL OR jsonb_typeof(record)<>'object'
  OR record - ARRAY['transport','reason','event_id','body_sha256','body_bytes']<>'{}'::jsonb
  OR NOT record ?& ARRAY['transport','reason']
  OR jsonb_typeof(record->'transport') IS DISTINCT FROM 'string' OR jsonb_typeof(record->'reason') IS DISTINCT FROM 'string'
  OR (machine AND v_transport<>'machine') OR (NOT machine AND v_transport NOT IN('push_webhook','push_api'))
  OR v_reason NOT IN('SIGNATURE_INVALID','AUTHORITY_MISMATCH','MALFORMED_BODY','SCHEMA_INVALID','CAPABILITY_NOT_LISTED','CONNECTION_INACTIVE','INTAKE_REFUSED')
  OR (NOT machine AND v_reason IN('AUTHORITY_MISMATCH','CAPABILITY_NOT_LISTED'))
  OR (record ? 'event_id' AND jsonb_typeof(record->'event_id')<>'null' AND (jsonb_typeof(record->'event_id')<>'string' OR record->>'event_id' !~ '^fixture:[a-z0-9_-]{1,112}$'))
  OR (record ? 'body_sha256' AND jsonb_typeof(record->'body_sha256')<>'null' AND (jsonb_typeof(record->'body_sha256')<>'string' OR record->>'body_sha256' !~ '^[a-f0-9]{64}$'))
  OR (record ? 'body_bytes' AND jsonb_typeof(record->'body_bytes')<>'null' AND (jsonb_typeof(record->'body_bytes')<>'number'
   OR record->>'body_bytes' !~ '^(0|[1-9][0-9]{0,7})$' OR (record->>'body_bytes')::integer>v_limit))
 THEN RAISE EXCEPTION 'CONNECTOR_REFUSAL_INVALID' USING ERRCODE='22023'; END IF;
 IF inactive THEN v_reason:='CONNECTION_INACTIVE'; END IF;
 INSERT INTO control_plane.lp11_connector_refusal_scope(transaction_id,binding_id,tenant_id,login)
  VALUES(pg_current_xact_id(),b.id,b.tenant_id,session_user);
 -- One writer per binding for the cap check; a flood on one binding never waits on another tenant's.
 PERFORM pg_advisory_xact_lock(hashtextextended('connector-refusal:'||b.id::text,0));
 SELECT count(*) INTO v_used FROM connector.intake_refusal r
  WHERE r.tenant_id=b.tenant_id AND r.binding_id=b.id AND r.received_at>=(v_day::timestamp AT TIME ZONE 'UTC');
 IF v_used<200 THEN
  INSERT INTO connector.intake_refusal(tenant_id,id,binding_id,transport,reason,event_id,body_sha256,body_bytes)
  VALUES(b.tenant_id,gen_random_uuid(),b.id,v_transport,v_reason,
   CASE WHEN v_reason='CONNECTION_INACTIVE' THEN NULL ELSE nullif(record->>'event_id','') END,
   CASE WHEN v_reason='CONNECTION_INACTIVE' THEN NULL ELSE record->>'body_sha256' END,
   CASE WHEN v_reason='CONNECTION_INACTIVE' THEN NULL ELSE (record->>'body_bytes')::integer END);
 ELSE
  INSERT INTO connector.intake_refusal_overflow AS o(tenant_id,binding_id,day,reason,count) VALUES(b.tenant_id,b.id,v_day,v_reason,1)
  ON CONFLICT (tenant_id,binding_id,day,reason) DO UPDATE SET count=o.count+1;
 END IF;
 DELETE FROM control_plane.lp11_connector_refusal_scope WHERE transaction_id=pg_current_xact_id_if_assigned() AND binding_id=b.id;
END $$;

CREATE FUNCTION connector.note_refusal(binding_id uuid, token text, record jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE b connector.binding;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'CONNECTOR_INPUT_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT * INTO b FROM connector.binding x WHERE x.id=note_refusal.binding_id FOR SHARE;
 -- Not this server's binding or not its token: nothing is recorded, and the caller cannot tell.
 IF NOT FOUND OR token IS NULL OR octet_length(token) NOT BETWEEN 32 AND 256
  OR b.token_sha256 IS DISTINCT FROM encode(sha256(convert_to(token,'UTF8')),'hex')
  OR b.environment<>'synthetic_demo' OR b.endpoint_kind<>'fake'
  OR EXISTS(SELECT FROM connector.machine_connection m WHERE m.id=b.id)
 THEN RETURN; END IF;
 IF app.lp11_policy_tenant() IS NOT NULL AND app.lp11_policy_tenant() IS DISTINCT FROM b.tenant_id THEN
  RAISE EXCEPTION 'CONNECTOR_INPUT_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM connector.record_refusal(b,b.revoked_at IS NOT NULL OR b.expires_at<=clock_timestamp(),record,false);
END $$;

CREATE FUNCTION connector.machine_note_refusal(c uuid, token text, record jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE b connector.binding; conn connector.machine_connection;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'CONNECTOR_INPUT_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT * INTO conn FROM connector.machine_connection WHERE id=c FOR SHARE;
 SELECT * INTO b FROM connector.binding WHERE id=c FOR SHARE;
 -- Unlike connector.machine_authority this accepts revoked, disconnected and expired connections, so they can be
 -- recorded as CONNECTION_INACTIVE; the token must still match the stored hash.
 IF conn.id IS NULL OR b.id IS NULL OR token IS NULL OR octet_length(token) NOT BETWEEN 32 AND 256
  OR b.token_sha256 IS DISTINCT FROM encode(sha256(convert_to(token,'UTF8')),'hex')
  OR b.environment<>'synthetic_demo' OR b.endpoint_kind<>'fake'
 THEN RETURN; END IF;
 IF app.lp11_policy_tenant() IS NOT NULL AND app.lp11_policy_tenant() IS DISTINCT FROM b.tenant_id THEN
  RAISE EXCEPTION 'CONNECTOR_INPUT_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM connector.record_refusal(b,conn.revoked_at IS NOT NULL OR conn.disconnected_at IS NOT NULL
  OR b.revoked_at IS NOT NULL OR b.expires_at<=clock_timestamp(),record,true);
END $$;

ALTER FUNCTION connector.record_refusal(connector.binding,boolean,jsonb,boolean) OWNER TO jobguard_migration;
ALTER FUNCTION connector.note_refusal(uuid,text,jsonb) OWNER TO jobguard_migration;
ALTER FUNCTION connector.machine_note_refusal(uuid,text,jsonb) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION connector.record_refusal(connector.binding,boolean,jsonb,boolean) FROM PUBLIC,jobguard_runtime,jobguard_connector,jobguard_machine,jobguard_infrastructure,jobguard_identity,jobguard_worker;
REVOKE ALL ON FUNCTION connector.note_refusal(uuid,text,jsonb) FROM PUBLIC,jobguard_runtime,jobguard_machine,jobguard_infrastructure,jobguard_identity,jobguard_worker;
REVOKE ALL ON FUNCTION connector.machine_note_refusal(uuid,text,jsonb) FROM PUBLIC,jobguard_runtime,jobguard_connector,jobguard_infrastructure,jobguard_identity,jobguard_worker;
GRANT EXECUTE ON FUNCTION connector.note_refusal(uuid,text,jsonb) TO jobguard_connector;
GRANT EXECUTE ON FUNCTION connector.machine_note_refusal(uuid,text,jsonb) TO jobguard_machine;

-- Rejected inbound delivery reports can be acknowledged by (namespace, event_id): connector.input_event has no uuid.
ALTER TABLE app.connector_exception_ack ADD COLUMN input_namespace text, ADD COLUMN input_event_id text;
ALTER TABLE app.connector_exception_ack DROP CONSTRAINT connector_exception_ack_kind_check;
ALTER TABLE app.connector_exception_ack DROP CONSTRAINT connector_exception_ack_check;
ALTER TABLE app.connector_exception_ack ADD CONSTRAINT connector_exception_ack_kind_check CHECK(kind IN('quarantine','delivery','inbound_rejection'));
ALTER TABLE app.connector_exception_ack ADD CONSTRAINT connector_exception_ack_check CHECK(
    (kind='quarantine' AND quarantine_id IS NOT NULL AND delivery_id IS NULL AND cleared_problem IS NULL AND cleared_outbox_updated_at IS NULL AND input_namespace IS NULL AND input_event_id IS NULL)
 OR (kind='delivery' AND delivery_id IS NOT NULL AND quarantine_id IS NULL AND cleared_problem IS NOT NULL AND cleared_outbox_updated_at IS NOT NULL AND input_namespace IS NULL AND input_event_id IS NULL)
 OR (kind='inbound_rejection' AND input_namespace IS NOT NULL AND input_event_id IS NOT NULL AND quarantine_id IS NULL AND delivery_id IS NULL AND cleared_problem IS NULL AND cleared_outbox_updated_at IS NULL));
ALTER TABLE app.connector_exception_ack ADD CONSTRAINT connector_exception_ack_inbound_key UNIQUE(tenant_id,input_namespace,input_event_id);
ALTER TABLE app.connector_exception_ack ADD CONSTRAINT connector_exception_ack_inbound_fk
 FOREIGN KEY(tenant_id,input_namespace,input_event_id) REFERENCES connector.input_event(tenant_id,namespace,event_id);

CREATE OR REPLACE FUNCTION app.connector_exceptions(p_session uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; a uuid; ops boolean; fin boolean;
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

CREATE FUNCTION app.connector_exception_ack_inbound(p_session uuid, p_command uuid, p_namespace text, p_event_id text, p_reason text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; a uuid; h text; len integer;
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

ALTER FUNCTION app.connector_exception_ack_inbound(uuid,uuid,text,text,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.connector_exception_ack_inbound(uuid,uuid,text,text,text) FROM PUBLIC,jobguard_connector,jobguard_machine,jobguard_infrastructure,jobguard_identity,jobguard_worker;
GRANT EXECUTE ON FUNCTION app.connector_exception_ack_inbound(uuid,uuid,text,text,text) TO jobguard_runtime;
COMMIT;
