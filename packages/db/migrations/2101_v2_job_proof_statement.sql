-- Q91 / V2-PROOF-STMT. A linked V2 builder can answer the job proof statement
-- ("Does this job include electrical work?") before any upload.
-- Main's app.answer_job_proof_statement (0734) runs only on the demo database (current_database() check)
-- and asks app.job_proof_authority for a home practice-session digest, which a linked V2 session never
-- has. So on V2 every job kept the default requirement, an electrical certificate, and G2 (which leaves
-- certificates out, F6) showed no handover photo. This migration leaves 0734 and its grants unchanged
-- and adds a V2-owned writer.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  -- Mirror of 0734 answer_job_proof_statement; parity test "Q91 parity" in
  -- tools/v2/seed.integration.test.mjs compares the two bodies. Only four things differ:
  -- 1. The authority. 0734's job_proof_authority(j,true) is replaced by 2089's V2 path: the credential
  --    must resolve through app.v2_work_plan_editor (live linked credential, bound firm), the bound
  --    tenant must be the transaction's, and the job must belong to that firm through the owned-job walk
  --    0734 uses. Then 0734's locking (job share lock, job-proof advisory lock, member share lock) and
  --    its after-wait re-check, with the practice member that bind_request set, as 0734 does.
  -- 2. 0734's demo-database check is left out: this function exists only on the V2 database.
  -- 3. canChange is read from 2089's V2 mirror of read_job_proof_statement (main's refuses a linked
  --    session); the mirror returns exactly what main's does.
  -- 4. A fresh answer also appends a v2.proof.statement_recorded event naming the builder's real
  --    membership (from the linked credential), as every V2 proof write does. 0734's own checked audit
  --    event, the statement row and the receipt keep the practice member, as 0734 writes them (the
  --    checked seal requires the bound member, and the foreign keys are to the practice tenant).
  -- From "IF c->>'version'" to "RETURN response;" the body is 0734's, line for line, apart from 2 to 4.
  CREATE OR REPLACE FUNCTION app.v2_answer_job_proof_statement(credential_digest text, j uuid, c jsonb)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET timezone = 'UTC'
  AS $fn$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; a uuid; cid uuid; digest text; prior app.command_receipt;
 s app.job_proof_statement; view jsonb; response jsonb; payload jsonb; editor uuid; firm text; d text; owned boolean;
BEGIN
 -- V2 authority, in place of 0734's job_proof_authority(j,true).
 IF t IS NULL OR j IS NULL OR credential_digest IS NULL THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 editor:=app.v2_work_plan_editor(credential_digest);
 firm:=app.current_firm_profile_key();
 IF editor IS NULL OR firm IS NULL OR left(firm,9)<>'practice:' OR t IS DISTINCT FROM app.lp11_policy_tenant()
 THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 d:=substr(firm,10);
 WITH RECURSIVE owned_job(id) AS (
  SELECT id FROM app.job WHERE tenant_id=t AND practice_session_digest=d
  UNION
  SELECT next_job.id FROM owned_job source JOIN app.job next_job ON next_job.tenant_id=t
   AND next_job.provenance='imported' AND next_job.practice_session_digest IS NULL
  WHERE EXISTS(SELECT 1 FROM app.job_import_v3 i WHERE i.tenant_id=t AND i.job_id=next_job.id AND i.source_job_id=source.id)
  OR EXISTS(SELECT 1 FROM app.imported_job_baseline ib
   JOIN app.job_party_binding imported ON(imported.tenant_id,imported.job_id,imported.id)=(ib.tenant_id,ib.job_id,ib.party_binding_id)
   JOIN app.job_party_binding origin ON origin.tenant_id=t AND origin.job_id=source.id
    AND origin.customer_revision_id=imported.customer_revision_id AND origin.site_revision_id=imported.site_revision_id AND origin.paying_party_revision_id=imported.paying_party_revision_id
   WHERE ib.tenant_id=t AND ib.job_id=next_job.id AND NOT EXISTS(SELECT 1 FROM app.job_import_v3 i WHERE i.tenant_id=t AND i.job_id=next_job.id)
    AND EXISTS(SELECT 1 FROM app.command_receipt r WHERE r.tenant_id=t AND r.command_type='job.adopt_in_flight' AND r.status='succeeded'
     AND r.semantic_key='import:'||next_job.id::text AND r.result->>'jobId'=next_job.id::text AND r.result->>'sourceJobId'=source.id::text))
 ) SELECT EXISTS(SELECT 1 FROM owned_job WHERE id=j) INTO owned;
 IF NOT owned THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='42501'; END IF;
 a:=app.current_actor();
 -- 0734's locking path, then its re-check after the waits.
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
 PERFORM pg_advisory_xact_lock(hashtextextended('job-proof:'||t::text||':'||j::text,0));
 PERFORM 1 FROM app.membership WHERE tenant_id=t AND id=a FOR SHARE;
 IF a IS NULL OR editor IS DISTINCT FROM app.v2_work_plan_editor(credential_digest) OR firm IS DISTINCT FROM app.current_firm_profile_key()
  OR NOT EXISTS(SELECT 1 FROM app.membership m WHERE m.tenant_id=t AND m.id=a
   AND m.role='owner' AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
   AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE r.tenant_id=t AND r.membership_id=a))
 THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF c->>'version' IS DISTINCT FROM 'practice-proof-command.v1' OR c->>'action' IS DISTINCT FROM 'answer_statement'
  OR c-ARRAY['version','action','commandId','includesElectricalWork']<>'{}'::jsonb
  OR c->>'commandId' IS NULL OR c->>'commandId' !~ '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$' OR jsonb_typeof(c->'includesElectricalWork') IS DISTINCT FROM 'boolean'
 THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='22023'; END IF;
 cid:=(c->>'commandId')::uuid; c:=jsonb_set(c,'{commandId}',to_jsonb(cid::text)); digest:=app.final_lock_hash(jsonb_build_object('jobId',j,'actorId',a,'command',c));
 PERFORM pg_advisory_xact_lock(hashtextextended('watchdog-command-id:'||t::text||':'||cid::text,0));
 SELECT * INTO prior FROM app.command_receipt WHERE tenant_id=t AND command_id=cid;
 IF FOUND THEN
  IF prior.command_type<>'proof.statement' OR prior.status<>'succeeded' OR prior.actor_membership_id<>a OR prior.semantic_key<>'proof-statement:'||j::text||':'||cid::text OR prior.request_hash<>digest OR prior.result->>'jobId' IS DISTINCT FROM j::text THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;
  PERFORM app.validate_job_proof_receipt(t,cid);
  RETURN prior.result;
 END IF;
 IF EXISTS(SELECT 1 FROM app.command_receipt WHERE tenant_id=t AND command_id=cid)
  OR EXISTS(SELECT 1 FROM app.watchdog_command_identity WHERE tenant_id=t AND command_id=cid)
 THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;
 -- Existing legacy stores reserve their IDs even when they predate identity rows.
 IF EXISTS(
  SELECT command_id FROM app.planned_work_revision WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.readiness_decision WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.discrepancy_finding_revision WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.discrepancy_review_outcome WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.supplier_bill_supersession WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.supplier_match_revision WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.supplier_fact_revision WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.inbox_outcome_event WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.purchase_order_placement WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.stage_completion WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT id FROM app.evidence_upload WHERE tenant_id=t AND id=cid
  UNION ALL SELECT command_id FROM app.job_diary_entry WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.customer_message_source WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.job_work_state_event WHERE tenant_id=t AND command_id=cid
  UNION ALL SELECT command_id FROM app.job_link WHERE tenant_id=t AND command_id=cid
 ) THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE='23505'; END IF;
 PERFORM app.require_watchdog_live(j);
 view:=app.v2_job_proof_requirement(credential_digest,j,NULL);
 IF NOT (view->>'canChange')::boolean THEN RAISE EXCEPTION 'PROOF_STATEMENT_FROZEN' USING ERRCODE='55000'; END IF;
 SELECT * INTO s FROM app.job_proof_statement WHERE tenant_id=t AND job_id=j ORDER BY revision DESC LIMIT 1;
 IF s.id IS NULL OR s.includes_electrical_work IS DISTINCT FROM (c->>'includesElectricalWork')::boolean THEN
  INSERT INTO app.job_proof_statement(tenant_id,job_id,id,revision,includes_electrical_work,membership_id)
   VALUES(t,j,gen_random_uuid(),coalesce(s.revision,0)+1,(c->>'includesElectricalWork')::boolean,a) RETURNING * INTO s;
 END IF;
 INSERT INTO app.watchdog_command_identity(tenant_id,command_id,job_id,command_type,request_hash) VALUES(t,cid,j,'proof.statement',digest);
 response:=jsonb_build_object('version','practice-proof-statement-result.v1','jobId',j,'statement',jsonb_build_object('id',s.id,'includesElectricalWork',s.includes_electrical_work,'membershipId',s.membership_id,'recordedAt',s.recorded_at));
 INSERT INTO app.command_receipt(tenant_id,command_id,command_type,semantic_key,request_hash,status,result,actor_membership_id,completed_at)
  VALUES(t,cid,'proof.statement','proof-statement:'||j::text||':'||cid::text,digest,'succeeded',response,a,clock_timestamp());
 -- Existing checked audit writer allocates the audit head last.
 payload:=jsonb_build_object('references',jsonb_build_object('statementId',s.id,'commandId',cid),'hashes',jsonb_build_object('requestHash',digest));
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'version','audit.v1',
  'actorRef','membership:'||a::text,'eventType','proof.statement_recorded','subjectType','job','subjectRef',j::text,'payload',payload)),'checked_operation');
 -- V2: name the builder's real membership too, on the lower-trust chain as every V2 proof write does. Fresh answers only.
 PERFORM app.append_audit(jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'version','audit.v1','actorRef','membership:'||editor::text,
  'eventType','v2.proof.statement_recorded','subjectType','job','subjectRef',j::text,'payload',payload)));
 RETURN response;
END
  $fn$;
  ALTER FUNCTION app.v2_answer_job_proof_statement(text, uuid, jsonb) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_answer_job_proof_statement(text, uuid, jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_answer_job_proof_statement(text, uuid, jsonb) TO jobguard_runtime;
END
$v2$;
COMMIT;
