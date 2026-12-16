-- EP-D6b follow-up (#1252 pre-review P2-3): per-reason caps on the refused intake log. Before 0808 the log kept
-- at most 200 rows per binding per UTC day for all reasons together, so junk of one reason (say a flood of bad
-- signatures) could fill the day and leave only overflow counts for every later reason. connector.record_refusal now
-- keeps at most 30 rows per reason per binding per UTC day (seven reasons, so at most 210 rows); attempts above a
-- reason's cap still go to connector.intake_refusal_overflow with exact counts, as before. Same signature, owner and
-- ACL; the writers, the read and the tables are unchanged. Forward fix only: a corrective migration can restore the
-- 0795 body.
BEGIN;

CREATE OR REPLACE FUNCTION connector.record_refusal(b connector.binding, inactive boolean, record jsonb, machine boolean) RETURNS void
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
  WHERE r.tenant_id=b.tenant_id AND r.binding_id=b.id AND r.reason=v_reason AND r.received_at>=(v_day::timestamp AT TIME ZONE 'UTC');
 -- 0808: at most 30 rows per reason (was 200 for all reasons), so a flood of one reason cannot hide the others.
 IF v_used<30 THEN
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
ALTER FUNCTION connector.record_refusal(connector.binding,boolean,jsonb,boolean) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION connector.record_refusal(connector.binding,boolean,jsonb,boolean) FROM PUBLIC,jobguard_runtime,jobguard_connector,jobguard_machine,jobguard_infrastructure,jobguard_identity,jobguard_worker;

COMMIT;
