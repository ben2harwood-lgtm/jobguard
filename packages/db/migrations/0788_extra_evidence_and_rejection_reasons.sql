-- EP-CC-S2b (Enterprise R1, workstream F2): the evidence in front of the approver, and reasons on rejections. Synthetic practice only; Gate G1 stays
-- closed. Contract: docs/contracts/extra-entitlement-v1.md, section "Evidence and rejection reasons" (ENTERPRISE-R1-F §4.2 and §4.3).
--   * Evidence list: when a request opens, the server stores an immutable list of the evidence then current for the extra, keyed by the request:
--     the origin photo, the resident confirmation and the price's basis evidence, each with the evidence object's sha256. Invalidated evidence is
--     not current and is left out. A header row records how many items there are, so an empty list is distinguishable from a request opened before
--     this migration ("not recorded"). The request hash is not changed. Written by an AFTER INSERT trigger on app.extra_approval_request, so every
--     path that opens a request records one; nothing else writes it and nothing can change it.
--   * Rejection reasons: a v2 rejection names one of not_agreed, price_too_high, quantity_disputed, included_in_rate, already_on_order,
--     insufficient_evidence or not_authorised_work, and may add a note of 1..500 characters. The reason stays on the outcome row as before; the note
--     is a separate immutable row bound by foreign key to the exact rejected outcome (request, command, kind and reason). Contractor: app.xa_reject_v2.
--     Client link: app.xa_client_decide_v2. Customer session: identity.extra_customer_approval takes optional reasonCode and note on decide. No path
--     lets the client give an amount. v1 rejection commands, and customer decide inputs without the new keys, behave exactly as before.
-- Grants: the runtime gets SELECT on the three new tables. app.xa_reject_v2 and app.xa_client_decide_v2 are SECURITY DEFINER, owned by
-- jobguard_migration, EXECUTE for jobguard_runtime only; the routines they call keep their own LP-6d binding checks. The trigger function, the note
-- writer and the reason check are ungranted.
BEGIN;

-- 1. The seven rejection reasons (ENTERPRISE-R1-F §4.3). Reads no table.
CREATE FUNCTION app.xa_rejection_reason_valid(p_reason text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(p_reason IN('not_agreed','price_too_high','quantity_disputed','included_in_rate','already_on_order','insufficient_evidence','not_authorised_work'),false)
$$;
-- A rejection note: 1..500 characters, not only whitespace (space, tab, line breaks, form feed, vertical tab: the same set the API refuses), and no
-- control characters other than tab and line breaks, and no bidirectional embedding, override or isolate marks (they can make the text read otherwise).
CREATE FUNCTION app.xa_rejection_note_valid(p_note text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(char_length(p_note) BETWEEN 1 AND 500 AND p_note !~ '^[ \t\n\r\f\v]*$'
  AND p_note !~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u200E\u200F\u202A-\u202E\u2066-\u2069]',false)
$$;

-- 2. The request's evidence list: a header per request and up to three items.
CREATE TABLE app.extra_request_evidence_list (
 tenant_id uuid NOT NULL, request_id uuid NOT NULL, job_id uuid NOT NULL, variation_id uuid NOT NULL,
 list_version text NOT NULL DEFAULT 'extra-request-evidence.v1' CHECK(list_version='extra-request-evidence.v1'),
 item_count smallint NOT NULL CHECK(item_count BETWEEN 0 AND 3),
 server_recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,request_id), UNIQUE(tenant_id,job_id,request_id),
 FOREIGN KEY(tenant_id,job_id,variation_id,request_id) REFERENCES app.extra_approval_request(tenant_id,job_id,variation_id,id)
);
CREATE TABLE app.extra_request_evidence (
 tenant_id uuid NOT NULL, request_id uuid NOT NULL, job_id uuid NOT NULL,
 ordinal smallint NOT NULL CHECK(ordinal BETWEEN 1 AND 3),
 evidence_role text NOT NULL CHECK(evidence_role IN('origin_photo','resident_confirmation','basis_evidence')),
 evidence_id uuid NOT NULL, sha256 char(64) NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 PRIMARY KEY(tenant_id,request_id,ordinal), UNIQUE(tenant_id,request_id,evidence_role),
 FOREIGN KEY(tenant_id,job_id,request_id) REFERENCES app.extra_request_evidence_list(tenant_id,job_id,request_id),
 FOREIGN KEY(tenant_id,job_id,evidence_id) REFERENCES app.evidence_object(tenant_id,job_id,id)
);
-- 3. The note on a rejection, bound to the exact rejected outcome through a unique key on the outcome's own columns.
CREATE UNIQUE INDEX extra_approval_outcome_rejection_key ON app.extra_approval_outcome(tenant_id,request_id,command_id,kind,reason_code);
CREATE TABLE app.extra_rejection_note (
 tenant_id uuid NOT NULL, request_id uuid NOT NULL, command_id uuid NOT NULL,
 kind text NOT NULL DEFAULT 'rejected' CHECK(kind='rejected'),
 reason_code text NOT NULL CHECK(reason_code IN('not_agreed','price_too_high','quantity_disputed','included_in_rate','already_on_order','insufficient_evidence','not_authorised_work')),
 note text NOT NULL CHECK(app.xa_rejection_note_valid(note)),
 server_recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,request_id),
 FOREIGN KEY(tenant_id,request_id,command_id,kind,reason_code) REFERENCES app.extra_approval_outcome(tenant_id,request_id,command_id,kind,reason_code)
);
DO $$ DECLARE n text; BEGIN
 FOREACH n IN ARRAY ARRAY['extra_request_evidence_list','extra_request_evidence','extra_rejection_note'] LOOP
  EXECUTE format('ALTER TABLE app.%I OWNER TO jobguard_migration',n);
  EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY',n);
  EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY',n);
  EXECUTE format('CREATE POLICY tenant_isolation ON app.%I FOR ALL TO jobguard_migration,jobguard_runtime USING (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'''')::uuid) WITH CHECK (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'''')::uuid)',n);
  EXECUTE format('REVOKE ALL ON app.%I FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure',n);
  EXECUTE format('GRANT SELECT ON app.%I TO jobguard_runtime',n);
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON app.%I FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_commercial_mutation()',n||'_immutable',n);
  EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON app.%I FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation()',n||'_no_truncate',n);
 END LOOP;
END $$;
-- The customer session's rejection runs as the migration-owned customer routine with no request binding (the 0765 pattern): one INSERT policy,
-- scoped by app.lp11_extra_customer_tenant to the issued request and the command being run.
CREATE POLICY lp11_extra_customer_decide_note ON app.extra_rejection_note FOR INSERT TO jobguard_migration
 WITH CHECK (tenant_id=app.lp11_extra_customer_tenant('request',request_id) AND tenant_id=app.lp11_extra_customer_tenant('command',command_id));

-- 4. Record the evidence list when a request opens. Same transaction, same writer as the request row.
CREATE FUNCTION app.xa_record_request_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE items jsonb;
BEGIN
 SELECT coalesce(jsonb_agg(jsonb_build_object('role',c.evidence_role,'id',e.id,'sha256',e.sha256) ORDER BY c.rank),'[]'::jsonb) INTO items
  FROM (SELECT 1 rank,'origin_photo' evidence_role,o.evidence_id id FROM app.extra_origin o WHERE (o.tenant_id,o.job_id,o.variation_id)=(NEW.tenant_id,NEW.job_id,NEW.variation_id)
   UNION ALL SELECT 2,'resident_confirmation',o.resident_confirmation_evidence_id FROM app.extra_origin o WHERE (o.tenant_id,o.job_id,o.variation_id)=(NEW.tenant_id,NEW.job_id,NEW.variation_id)
   UNION ALL SELECT 3,'basis_evidence',p.basis_evidence_id FROM app.extra_pricing_basis p
    WHERE NEW.binding_id IS NOT NULL AND (p.tenant_id,p.job_id,p.variation_id,p.binding_id)=(NEW.tenant_id,NEW.job_id,NEW.variation_id,NEW.binding_id)) c
  JOIN app.evidence_object e ON (e.tenant_id,e.job_id,e.id)=(NEW.tenant_id,NEW.job_id,c.id)
  WHERE NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE (i.tenant_id,i.evidence_id)=(e.tenant_id,e.id));
 INSERT INTO app.extra_request_evidence_list(tenant_id,request_id,job_id,variation_id,item_count)
 VALUES(NEW.tenant_id,NEW.id,NEW.job_id,NEW.variation_id,jsonb_array_length(items));
 INSERT INTO app.extra_request_evidence(tenant_id,request_id,job_id,ordinal,evidence_role,evidence_id,sha256)
 SELECT NEW.tenant_id,NEW.id,NEW.job_id,x.ord,x.v->>'role',(x.v->>'id')::uuid,x.v->>'sha256' FROM jsonb_array_elements(items) WITH ORDINALITY x(v,ord);
 RETURN NULL;
END $$;
CREATE TRIGGER request_evidence_list AFTER INSERT ON app.extra_approval_request FOR EACH ROW EXECUTE FUNCTION app.xa_record_request_evidence();

-- 5. The note writer, called only by the three rejection paths below after their outcome row exists. A rejection without a note writes nothing here.
CREATE FUNCTION app.xa_record_rejection_note(p_tenant uuid,p_request uuid,p_command uuid,p_reason text,p_note text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
BEGIN
 IF NOT app.xa_rejection_reason_valid(p_reason) OR (p_note IS NOT NULL AND NOT app.xa_rejection_note_valid(p_note)) THEN
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 IF p_note IS NOT NULL THEN
  INSERT INTO app.extra_rejection_note(tenant_id,request_id,command_id,reason_code,note) VALUES(p_tenant,p_request,p_command,p_reason,p_note);
 END IF;
END $$;

-- 6. Contractor rejection v2: the same step rules as app.xa_approve (which it calls, with its LP-6d binding check), one of the seven reasons, an optional note.
CREATE FUNCTION app.xa_reject_v2(p_job uuid,p_request uuid,p_command uuid,p_actor uuid,p_step integer,p_hash text,p_net bigint,p_reason text,p_note text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r jsonb;
BEGIN
 IF NOT app.xa_rejection_reason_valid(p_reason) OR (p_note IS NOT NULL AND NOT app.xa_rejection_note_valid(p_note)) THEN
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 r:=app.xa_approve(p_job,p_request,p_command,p_actor,p_step,p_hash,p_net,true,p_reason);
 PERFORM app.xa_record_rejection_note(nullif(current_setting('app.tenant_id',true),'')::uuid,p_request,p_command,p_reason,p_note);
 RETURN r;
END $$;

-- 7. Client-link decision v2: an approval takes no reason or note; a rejection takes one of the seven reasons and an optional note.
CREATE FUNCTION app.xa_client_decide_v2(p_job uuid,p_request uuid,p_command uuid,p_actor uuid,p_token_hash text,p_email text,p_hash text,p_net bigint,p_reject boolean,p_reason text,p_note text,p_role_name text,p_tester text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r jsonb;
BEGIN
 IF p_reject IS NULL OR (p_reject AND (NOT app.xa_rejection_reason_valid(p_reason) OR (p_note IS NOT NULL AND NOT app.xa_rejection_note_valid(p_note))))
  OR (NOT p_reject AND (p_reason IS NOT NULL OR p_note IS NOT NULL)) THEN
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 r:=app.xa_client_decide(p_job,p_request,p_command,p_actor,p_token_hash,p_email,p_hash,p_net,p_reject,p_reason,p_role_name,p_tester);
 IF p_reject THEN PERFORM app.xa_record_rejection_note(nullif(current_setting('app.tenant_id',true),'')::uuid,p_request,p_command,p_reason,p_note); END IF;
 RETURN r;
END $$;

-- 8. The customer session's decide takes optional reasonCode and note (latest body 0765; only the decide input, its content and the note are new).
CREATE OR REPLACE FUNCTION identity.extra_customer_approval(t uuid,j uuid,c uuid,digest text,input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s app.extra_client_session; k app.extra_client_link; q app.extra_approval_request; result jsonb; content jsonb; legacy jsonb; claim jsonb; prior record; items jsonb:='[]';
 v2 boolean; v_reason text; v_note text;
BEGIN
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,417));
 IF app.lp11_open_extra_customer(t,j,c,digest,'resolve') IS NOT TRUE
  OR identity.extra_customer_use(t,j,c,digest,NULL,'resolve') IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT * INTO s FROM app.extra_client_session WHERE tenant_id=t AND token_digest=digest;
 SELECT * INTO k FROM app.extra_client_link WHERE tenant_id=t AND id=s.link_id;
 IF input->>'version' IS DISTINCT FROM 'extra-customer.v1' OR input->>'jobId' IS DISTINCT FROM j::text
  OR input->>'action' IS NULL OR input->>'action' NOT IN('queue','view','decide','history')
  OR (input-ARRAY['version','jobId','action','requestId','commandId','revisionHash','netPence','decision']
   -CASE WHEN input->>'action'='decide' THEN ARRAY['reasonCode','note'] ELSE ARRAY[]::text[] END)<>'{}'::jsonb THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF input->>'action'='history' THEN
  FOR prior IN SELECT f.request_id,f.approved_hash,f.approved_net_pence,f.server_recorded_at FROM app.extra_approval_step_fact f
   WHERE f.tenant_id=t AND f.job_id=j AND f.actor_membership_id=c AND f.actor_kind='client_approver' LOOP
   -- Read authority remains current for each returned request, never the sponsor's.
   PERFORM app.lp6d_client_view_authority(j,prior.request_id,c,k.recipient);
   items:=items||jsonb_build_array(jsonb_build_object('requestId',prior.request_id,'revisionHash',prior.approved_hash,'netPence',prior.approved_net_pence,'decision','approve','recordedAt',prior.server_recorded_at));
  END LOOP;
  FOR prior IN SELECT o.request_id,o.kind,o.server_recorded_at FROM app.extra_approval_outcome o
   WHERE o.tenant_id=t AND o.job_id=j AND o.actor_membership_id=c AND o.actor_kind='client_approver' AND o.kind='rejected' LOOP
   PERFORM app.lp6d_client_view_authority(j,prior.request_id,c,k.recipient);
   items:=items||jsonb_build_array(jsonb_build_object('requestId',prior.request_id,'decision','reject','recordedAt',prior.server_recorded_at));
  END LOOP;
  PERFORM app.lp11_close_extra_customer();
  RETURN jsonb_build_object('items',items);
 END IF;
 IF input->>'action'<>'queue' AND input->>'requestId' IS DISTINCT FROM k.request_id::text THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT * INTO q FROM app.extra_approval_request WHERE tenant_id=t AND id=k.request_id AND job_id=j;
 -- Retry uses the same semantic input and current authority even after consumption.
 IF input->>'action'='decide' THEN
  -- EP-CC-S2b: a rejection may name one of the seven reasons and add a note. Without either key the input, content and reason are exactly as before.
  v2:=(input ? 'reasonCode') OR (input ? 'note');
  IF v2 AND (input->>'decision' IS DISTINCT FROM 'reject'
    OR (input ? 'reasonCode' AND (jsonb_typeof(input->'reasonCode') IS DISTINCT FROM 'string' OR NOT app.xa_rejection_reason_valid(input->>'reasonCode')))
    OR (input ? 'note' AND jsonb_typeof(input->'note') NOT IN('string','null'))
    OR (jsonb_typeof(input->'note')='string' AND NOT app.xa_rejection_note_valid(input->>'note'))) THEN
   RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  v_reason:=CASE WHEN input->>'decision'='reject' THEN coalesce(input->>'reasonCode','not_agreed') END;
  v_note:=CASE WHEN jsonb_typeof(input->'note')='string' THEN input->>'note' END;
  IF (SELECT count(*) FROM jsonb_object_keys(input-ARRAY['reasonCode','note']))<>8 OR input->>'decision' IS NULL OR input->>'decision' NOT IN('approve','reject')
   OR input->>'revisionHash' IS NULL OR input->>'revisionHash' !~ '^[a-f0-9]{64}$' OR (input->>'netPence')::bigint NOT BETWEEN 1 AND 1000000000000 THEN
   RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  PERFORM app.lp6_bind_client_approver(t,j,c,k.token_hash,k.recipient);
  PERFORM app.lp11_record_extra_customer_command(t,j,c,(input->>'commandId')::uuid);
  content:=jsonb_build_object('jobId',j,'requestId',q.id,'token',k.token_hash,'email',lower(k.recipient),'hash',input->>'revisionHash','net',(input->>'netPence')::bigint,
   'decision',input->>'decision','reason',v_reason,'role','Named fictional client approver','tester','customer-session:'||s.id::text)
   ||CASE WHEN v2 THEN jsonb_build_object('note',v_note) ELSE '{}'::jsonb END;
  legacy:=jsonb_build_object('type','ClientDecideExtra','actor',c,'content',content);
  INSERT INTO app.extra_client_command_session VALUES(t,(input->>'commandId')::uuid,s.id) ON CONFLICT DO NOTHING;
  claim:=app.begin_command('repository-command.v1',(input->>'commandId')::uuid,'ClientDecideExtra','extra-client-decide:'||q.id::text||':'||(input->>'commandId'),
   jsonb_build_object('tenantId',t,'actorMembershipId',c,'subjectType','job','subjectRef',j),'{}',
   jsonb_build_object('version','repository-command.v1','actorMembershipId',c,'input',legacy,'legacyJson',app.final_lock_canonical(legacy)));
  IF claim->>'kind'='replay' THEN PERFORM app.lp11_close_extra_customer(); RETURN claim->'result'; END IF;
  result:=app.xa_client_decide(j,q.id,(input->>'commandId')::uuid,c,k.token_hash,k.recipient,input->>'revisionHash',(input->>'netPence')::bigint,
   input->>'decision'='reject',v_reason,'Named fictional client approver','customer-session:'||s.id::text);
  IF v2 THEN PERFORM app.xa_record_rejection_note(t,q.id,(input->>'commandId')::uuid,v_reason,v_note); END IF;
  PERFORM app.append_final_check_audit(gen_random_uuid(),'membership:'||c::text,j,'contractor.extra.client_decided',jsonb_build_object('commandId',input->>'commandId','requestId',q.id,'sessionId',s.id));
  result:=app.complete_command((input->>'commandId')::uuid,'{}');
  -- Run the decision, origin and managed receipt checks while the exact
  -- delegated scope is still available. Unrelated constraints stay deferred.
  SET CONSTRAINTS app.decision_check_complete, app.extra_event_raised_audit, app.lp5_command_completion IMMEDIATE;
  PERFORM app.lp11_close_extra_customer();
  RETURN result;
 END IF;
 IF EXISTS(SELECT 1 FROM app.extra_client_link_closure WHERE tenant_id=t AND link_id=k.id) THEN
  IF input->>'action'='queue' THEN PERFORM app.lp11_close_extra_customer(); RETURN jsonb_build_object('items','[]'::jsonb); END IF;
  RAISE EXCEPTION 'LINK_REPLAYED' USING ERRCODE='23514';
 END IF;
 IF clock_timestamp()>=k.expires_at THEN RAISE EXCEPTION 'LINK_EXPIRED' USING ERRCODE='23514'; END IF;
 IF q.request_revision<>(SELECT max(request_revision) FROM app.extra_approval_request WHERE tenant_id=t AND variation_id=q.variation_id) THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 IF EXISTS(SELECT 1 FROM app.extra_approval_outcome WHERE tenant_id=t AND request_id=q.id) THEN RAISE EXCEPTION 'ALREADY_DECIDED' USING ERRCODE='23514'; END IF;
 -- Checker r11: the read-only queue/view binds its own ClientViewExtra request before the
 -- guarded timing read. History stays unbound (it reads through the private view port).
 PERFORM app.lp6d_bind_client_viewer(t,j,c,k.token_hash,k.recipient);
 result:=jsonb_build_object('requestId',q.id,'revision',q.request_revision,'revisionHash',q.revision_hash,'netPence',q.net_pence,'lane','mandatory',
  'description',(SELECT description FROM app.variation WHERE tenant_id=t AND id=q.variation_id),
  'timingInputs',app.xc_timing(t,j,q.variation_id,q.id));
 PERFORM app.lp11_close_extra_customer();
 RETURN CASE WHEN input->>'action'='queue' THEN jsonb_build_object('items',jsonb_build_array(result)) ELSE result END;
END $$;

ALTER FUNCTION app.xa_rejection_reason_valid(text) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_rejection_note_valid(text) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_record_request_evidence() OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_record_rejection_note(uuid,uuid,uuid,text,text) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_reject_v2(uuid,uuid,uuid,uuid,integer,text,bigint,text,text) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_client_decide_v2(uuid,uuid,uuid,uuid,text,text,text,bigint,boolean,text,text,text,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_rejection_reason_valid(text),app.xa_rejection_note_valid(text),app.xa_record_request_evidence(),app.xa_record_rejection_note(uuid,uuid,uuid,text,text)
 FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure;
REVOKE ALL ON FUNCTION app.xa_reject_v2(uuid,uuid,uuid,uuid,integer,text,bigint,text,text),
 app.xa_client_decide_v2(uuid,uuid,uuid,uuid,text,text,text,bigint,boolean,text,text,text,text) FROM PUBLIC,jobguard_identity,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_reject_v2(uuid,uuid,uuid,uuid,integer,text,bigint,text,text),
 app.xa_client_decide_v2(uuid,uuid,uuid,uuid,text,text,text,bigint,boolean,text,text,text,text) TO jobguard_runtime;
COMMIT;
