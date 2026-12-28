-- Q74 / V2-G6A (migration 2201). A V2 builder closes the account through main's own final account, lock, Final
-- Check and final invoice. Main's close-out routines refuse every database except jobguard_synthetic_demo. Inside
-- the V2 database only, this migration re-installs six of them with main's own latest body, and the one change is
-- that predicate: jobguard_v2_local is also allowed, and there only for the shared practice tenant (1111...). Every
-- other line, owner, SECURITY DEFINER, search_path and grant stays main's (CREATE OR REPLACE keeps the owner and
-- grants). Receipts and allocation are 2202's.
-- The six: answer_job_proof_statement (the "no electrical work" statement), company_final_check_authority (the
-- Final Check request), lp11_bind_shadow_job and lp11_lock_practice_approval (the Final Check worker),
-- issue_practice_customer_invoice and issue_lock_bound_customer_invoice (the final invoice).
-- job_proof_authority: main's body with its two app.job_proof_session_digest() calls replaced by
-- app.v2_job_proof_session_digest(). Main's resolver maps the linked session's binding to the firm's namespace
-- digest and re-checks it through lp6, which refuses a namespace by design ("NON-CREDENTIALS", 0741). V2's
-- resolver takes no namespace on trust: it needs the signed-in person's own linked credential, set for this
-- transaction only by V2's close-out commands, which must pass app.v2_work_plan_editor (a live linked credential
-- of this firm held by an owner, app.v2_close_out_owner) and match the transaction's firm key. A namespace digest
-- alone, no credential, or a non-owner's credential is refused.
-- Main's commands never set it, so main's final account, lock and proof commands still refuse a V2 session.
-- Parity, catalog and authority tests: "Q74" in tools/v2/seed.integration.test.mjs; the bodies come from
-- tools/v2/test/close-out-routines.mjs. Main's databases: a no-op. Main's migration files are not changed.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2103.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

  -- V2's close-out authority: this transaction carries a linked credential (set only by V2's close-out) that is a
  -- live credential of this firm (app.v2_work_plan_editor). That is an owner's by construction: main's
  -- app.linked_practice_parent (reached through linked_practice_authority) refuses a credential unless its identity
  -- membership and its app.membership row are role 'owner', not revoked and not expired (0765). Close-out, lock, the
  -- Final Check request and issue so follow main's owner rule; the seed test "Q74 owner only" proves a demoted
  -- member is refused. Runtime may ask it.
CREATE OR REPLACE FUNCTION app.v2_close_out_owner() RETURNS boolean
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE credential text:=nullif(current_setting('app.v2_practice_credential',true),'');
BEGIN
 IF current_database()<>'jobguard_v2_local' OR credential IS NULL OR credential !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
 RETURN app.v2_work_plan_editor(credential) IS NOT NULL;
EXCEPTION WHEN invalid_authorization_specification THEN RETURN false;
END
$$;
  ALTER FUNCTION app.v2_close_out_owner() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_close_out_owner() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_close_out_owner() TO jobguard_runtime;

  -- V2's proof session digest. Owned by jobguard_migration, which owns job_proof_authority; nobody else may run it.
CREATE OR REPLACE FUNCTION app.v2_job_proof_session_digest() RETURNS text
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE b jsonb:=app.bound_context_reader(); credential text:=nullif(current_setting('app.v2_practice_credential',true),''); d text;
BEGIN
 -- Main's commands never set the V2 credential: they keep main's own resolver and its lp6 refusal, unchanged.
 IF credential IS NULL THEN RETURN app.job_proof_session_digest(); END IF;
 IF current_database()<>'jobguard_v2_local' OR b IS NULL
  OR (b->>'tenant_id')::uuid IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
  OR NOT app.v2_close_out_owner()
 THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT x.owner_digest INTO d FROM app.linked_practice_authority(credential) x;
 IF d IS NULL OR app.current_firm_profile_key() IS DISTINCT FROM 'practice:'||d THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN d;
END
$$;
  ALTER FUNCTION app.v2_job_proof_session_digest() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_job_proof_session_digest() FROM PUBLIC;

  -- app.answer_job_proof_statement: main's latest body is packages/db/migrations/0734_job_proof_statement.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.answer_job_proof_statement(j uuid,c jsonb) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET timezone='UTC' AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; a uuid; cid uuid; digest text; prior app.command_receipt;
 s app.job_proof_statement; view jsonb; response jsonb; payload jsonb;
BEGIN
 PERFORM app.job_proof_authority(j,true); a:=app.current_actor();
 IF c->>'version' IS DISTINCT FROM 'practice-proof-command.v1' OR c->>'action' IS DISTINCT FROM 'answer_statement'
  OR c-ARRAY['version','action','commandId','includesElectricalWork']<>'{}'::jsonb
  OR c->>'commandId' IS NULL OR c->>'commandId' !~ '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$' OR jsonb_typeof(c->'includesElectricalWork') IS DISTINCT FROM 'boolean'
 THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='22023'; END IF;
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_close_out_owner())) THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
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
 view:=app.read_job_proof_statement(j);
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
 RETURN response;
END $$;

  -- app.company_final_check_authority: main's latest body is packages/db/migrations/0700_company_final_check.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.company_final_check_authority(j uuid,b jsonb) RETURNS void
 LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE t uuid:=(b->>'tenant_id')::uuid; a uuid:=(b->>'actor_id')::uuid; practice_owned boolean;
BEGIN
 IF b IS NULL OR t IS NULL OR a IS NULL OR j IS NULL
  OR b IS DISTINCT FROM app.bound_context_reader()
  OR (current_database() IS DISTINCT FROM 'jobguard_synthetic_demo' AND (current_database() IS DISTINCT FROM 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_close_out_owner()))
  OR current_setting('transaction_isolation') IS DISTINCT FROM 'read committed'
  OR NOT pg_has_role(session_user,'jobguard_runtime','USAGE')
  OR t IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
 THEN RAISE EXCEPTION 'COMPANY_FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 -- The pair deliberately has no credential kind. Exclude EVERY tenant reachable
 -- through either non-real resolver, including revoked historical contractor sessions.
 -- Home practice has two fixed tenants; contractor sessions are tenant-bound.
 IF t IN ('11111111-1111-4111-8111-111111111111'::uuid,'33333333-3333-4333-8333-333333333333'::uuid)
  OR EXISTS(SELECT 1 FROM control_plane.contractor_practice_session s WHERE s.tenant_id=t)
  OR EXISTS(SELECT 1 FROM control_plane.practice_company_marker k WHERE k.tenant_id=t)
 THEN RAISE EXCEPTION 'COMPANY_FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 -- Same order as the existing lock: job, variations, membership, audit last.
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'COMPANY_FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM app.variation WHERE tenant_id=t AND job_id=j ORDER BY id FOR UPDATE;
 PERFORM 1 FROM app.membership WHERE tenant_id=t AND id=a FOR SHARE;
 -- Fresh statements AFTER all waits, and before any replay or business read/write.
 IF b IS DISTINCT FROM app.bound_context_reader()
  OR NOT EXISTS(SELECT 1 FROM app.membership m WHERE m.tenant_id=t AND m.id=a AND m.role='owner'
   AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp()))
  OR NOT EXISTS(SELECT 1 FROM app.job jb JOIN app.job_commercial_track tr ON (tr.tenant_id,tr.job_id)=(jb.tenant_id,jb.id)
   WHERE jb.tenant_id=t AND jb.id=j AND jb.practice_session_digest IS NULL
    AND tr.job_track='small_builder' AND tr.environment='synthetic_demo')
 THEN RAISE EXCEPTION 'COMPANY_FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 -- Follow all recorded parent forms, with UNION (not UNION ALL) to terminate cycles.
 WITH RECURSIVE edges(child,source) AS (
  SELECT i.job_id,i.source_job_id FROM app.job_import_v3 i WHERE i.tenant_id=t
  UNION SELECT (r.result->>'jobId')::uuid,nullif(r.result->>'sourceJobId','')::uuid FROM app.command_receipt r
   WHERE r.tenant_id=t AND r.command_type='job.adopt_in_flight' AND r.status='succeeded'
    AND r.result->>'jobId' IS NOT NULL
  UNION SELECT e.subject_ref::uuid,nullif(e.payload->'references'->>'sourceJobId','')::uuid FROM app.audit_event e
   WHERE e.tenant_id=t AND e.event_type='job.imported_baseline_attested' AND e.subject_type='job'
 ), parents(id) AS (
  SELECT j UNION SELECT edge.source FROM parents p JOIN edges edge ON edge.child=p.id WHERE edge.source IS NOT NULL
 ) SELECT EXISTS(SELECT 1 FROM parents p LEFT JOIN app.job jb ON jb.tenant_id=t AND jb.id=p.id
  WHERE jb.id IS NULL OR jb.practice_session_digest IS NOT NULL) INTO practice_owned;
 IF practice_owned THEN RAISE EXCEPTION 'COMPANY_FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

  -- app.lp11_bind_shadow_job: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.lp11_bind_shadow_job(t uuid,j uuid) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior control_plane.lp11_shadow_scope; owner_digest text; bound_tenant uuid:=app.lp11_policy_tenant();
BEGIN
 IF t IS NULL OR j IS NULL OR (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid))
  OR NOT (pg_has_role(session_user,'jobguard_shadow','USAGE') OR pg_has_role(session_user,'jobguard_shadow_emergency_access','USAGE'))
  OR pg_has_role(session_user,'jobguard_runtime','USAGE') THEN
  RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF bound_tenant IS NOT NULL AND t IS DISTINCT FROM bound_tenant THEN
  RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM control_plane.lp11_shadow_scope s WHERE s.transaction_id=pg_current_xact_id_if_assigned();
 IF FOUND THEN
  IF (prior.tenant_id,prior.job_id,prior.login) IS DISTINCT FROM (t,j,session_user)
   OR NOT prior.checked OR prior.expires_at<=clock_timestamp() THEN
   RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  RETURN;
 END IF;
 DELETE FROM control_plane.lp11_shadow_scope WHERE expires_at<=clock_timestamp();
 INSERT INTO control_plane.lp11_shadow_scope(transaction_id,tenant_id,job_id,login,expires_at)
 VALUES(pg_current_xact_id(),t,j,session_user,clock_timestamp()+interval '5 minutes');
 SELECT x.practice_session_digest INTO owner_digest
 FROM app.job x JOIN app.job_commercial_track tr ON(tr.tenant_id,tr.job_id)=(x.tenant_id,x.id)
 WHERE (x.tenant_id,x.id)=(t,j) AND tr.job_track='small_builder' AND tr.environment='synthetic_demo'
  AND x.status IN('live','invoiced','paid');
 IF NOT FOUND THEN RAISE EXCEPTION 'FINAL_CHECK_FORBIDDEN' USING ERRCODE='42501'; END IF;
 UPDATE control_plane.lp11_shadow_scope s SET checked=true,practice_digest=owner_digest
 WHERE s.transaction_id=pg_current_xact_id_if_assigned();
END $$;

  -- app.lp11_lock_practice_approval: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.lp11_lock_practice_approval(digest text,requested_tenant uuid) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE bound_tenant uuid:=app.lp11_policy_tenant(); member uuid; locked boolean;
BEGIN
 IF current_setting('app.evidence_pack_approval_fence',true) IS DISTINCT FROM 'on' THEN RETURN true; END IF;
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR requested_tenant IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid))
 OR (bound_tenant IS NOT NULL AND bound_tenant IS DISTINCT FROM requested_tenant) THEN RETURN false; END IF;
 member:=CASE requested_tenant
  WHEN '11111111-1111-4111-8111-111111111111'::uuid THEN 'd1500000-0000-4000-8000-000000000003'::uuid
  WHEN '33333333-3333-4333-8333-333333333333'::uuid THEN '33333333-3333-4333-8333-333333333335'::uuid
 END;
 IF member IS NULL THEN RETURN false; END IF;
 -- Lock order: session, then the fixed practice membership. Lock by identity
 -- first; evaluate mutable permission/deadlines in a fresh statement after ALL
 -- waits so neither a committed revocation nor elapsed expiry is overlooked.
 PERFORM 1 FROM control_plane.practice_session s
 WHERE s.token_digest=digest AND s.environment='synthetic_demo'
 FOR SHARE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT FROM control_plane.practice_session s WHERE s.token_digest=digest
  AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RETURN false; END IF;
 IF bound_tenant IS NULL THEN
  INSERT INTO control_plane.lp11_linked_parent_scope(transaction_id,tenant_id,membership_id)
  VALUES(pg_current_xact_id(),requested_tenant,member);
 END IF;
 PERFORM 1 FROM app.membership m WHERE m.tenant_id=requested_tenant AND m.id=member
  AND m.identity_user_id='d1500000-0000-4000-8000-000000000001'::uuid FOR SHARE;
 locked:=FOUND;
 IF bound_tenant IS NULL THEN
  DELETE FROM control_plane.lp11_linked_parent_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
 END IF;
 RETURN locked;
END $$;

  -- app.issue_practice_customer_invoice: main's latest body is packages/db/migrations/0764_practice_firm_name_invoice.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.issue_practice_customer_invoice(
 p_tenant uuid,p_job uuid,p_final_revision uuid,p_actor uuid,p_command uuid,p_recipient text,p_issued_on date
) RETURNS TABLE(invoice_id uuid,invoice_number text,pdf_sha256 text,total_pence bigint,source_hash text,outbox_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE issuer_name text:='Fictional Builder Ltd'; existing app.customer_invoice%ROWTYPE; final_row app.final_account_revision%ROWTYPE;
 n bigint; number text; artifact text; digest text; decision_id uuid:=gen_random_uuid();
 resolution_id uuid:=gen_random_uuid(); authorization_id uuid:=gen_random_uuid(); new_invoice uuid:=gen_random_uuid();
 request_digest text:=encode(public.digest(convert_to(p_job::text||p_final_revision::text||p_recipient||p_issued_on::text,'UTF8'),'sha256'),'hex');
 prior jsonb; party_snapshot jsonb; check_row record; lock_row app.final_account_lock; item jsonb;

 -- ASCII PDF 1.4 objects: offsets and lengths below are byte counts of the stored artifact.
 pdf_rows text[]:=ARRAY[]::text[]; pdf_objects text[]; pdf_offsets bigint[]:=ARRAY[0::bigint];
 pdf_raw text; pdf_line text; pdf_stream text; pdf_kids text:=''; pdf_xref bigint;
 pdf_page integer; pdf_pages integer; pdf_i integer; pdf_j integer; pdf_content integer; pdf_font integer;
BEGIN
 -- LP-6c identity only; existing permission and exact-approval checks follow.
 IF p_tenant IS DISTINCT FROM app.current_tenant() OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;

 IF p_tenant IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid THEN RAISE EXCEPTION 'tenant context mismatch' USING ERRCODE='42501'; END IF;
 PERFORM app.final_check_require_invoice_actor(p_tenant,p_job,p_actor);
 PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 PERFORM app.final_check_require_invoice_actor(p_tenant,p_job,p_actor);
 PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text||':'||p_job::text,130));
 IF EXISTS(SELECT 1 FROM app.command_receipt WHERE tenant_id=p_tenant AND command_id=p_command AND (command_type<>'customer_invoice.issue' OR actor_membership_id<>p_actor)) THEN RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT' USING ERRCODE='23505'; END IF;
 SELECT result INTO prior FROM app.command_receipt WHERE tenant_id=p_tenant AND command_id=p_command;
 IF FOUND THEN
   IF (SELECT request_hash FROM app.command_receipt WHERE tenant_id=p_tenant AND command_id=p_command)<>request_digest THEN RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT' USING ERRCODE='23505'; END IF;
   RETURN QUERY SELECT (prior->>'invoiceId')::uuid,prior->>'invoiceNumber',prior->>'pdfSha256',(prior->>'totalPence')::bigint,prior->>'sourceHash',prior->>'outboxStatus'; RETURN;
 END IF;
 PERFORM app.ch4_require_open(p_tenant,p_job);
 IF p_recipient !~ '^[^@ ]+@example\.invalid$' THEN RAISE EXCEPTION 'SYNTHETIC_RECIPIENT_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.membership WHERE tenant_id=p_tenant AND id=p_actor AND role='owner' AND revoked_at IS NULL) THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT r.* INTO final_row FROM app.final_account_revision r JOIN app.final_account_draft d ON(d.tenant_id,d.id)=(r.tenant_id,r.final_account_draft_id)
 WHERE r.tenant_id=p_tenant AND r.job_id=p_job AND r.id=p_final_revision AND d.current_revision_id=r.id AND NOT r.issue_blocked;
 IF NOT FOUND THEN RAISE EXCEPTION 'STALE_OR_BLOCKED_FINAL_ACCOUNT'; END IF;
 SELECT * INTO existing FROM app.customer_invoice WHERE tenant_id=p_tenant AND final_account_revision_id=p_final_revision;
 IF FOUND THEN
  IF EXISTS(SELECT 1 FROM app.final_account_invoice_binding binding WHERE binding.tenant_id=p_tenant AND binding.job_id=p_job AND binding.invoice_id=existing.id AND binding.invoice_kind IN ('final','supplementary')) THEN RAISE EXCEPTION 'FINAL_INVOICE_ALREADY_ISSUED'; END IF;
  RETURN QUERY SELECT existing.id,existing.invoice_number::text,existing.pdf_sha256::text,existing.total_pence,existing.source_hash::text,'succeeded'::text; RETURN; END IF;
 SELECT * INTO check_row FROM app.require_authoritative_final_check(p_tenant,p_job);
 IF (SELECT count(*) FROM app.final_account_line WHERE tenant_id=p_tenant AND job_id=p_job AND final_account_revision_id=p_final_revision)=0 THEN RAISE EXCEPTION 'INVOICE_AMOUNT_INVALID'; END IF;
 IF final_row.net_pence IS DISTINCT FROM (SELECT sum(net_pence) FROM app.final_account_line WHERE tenant_id=p_tenant AND job_id=p_job AND final_account_revision_id=p_final_revision) OR final_row.tax_pence<>(final_row.net_pence+2)/5 OR final_row.total_pence<>final_row.net_pence+final_row.tax_pence THEN RAISE EXCEPTION 'FINAL_ACCOUNT_TOTAL_MISMATCH'; END IF;
 SELECT * INTO lock_row FROM app.final_account_lock WHERE tenant_id=p_tenant AND job_id=p_job;
 IF p_final_revision<>lock_row.final_account_revision_id OR final_row.baseline_quote_version_id<>lock_row.baseline_quote_version_id THEN RAISE EXCEPTION 'FINAL_INVOICE_REVISION_MISMATCH'; END IF;
 IF EXISTS(SELECT 1 FROM app.customer_invoice i LEFT JOIN app.final_account_invoice_binding b ON(b.tenant_id,b.job_id,b.invoice_id)=(i.tenant_id,i.job_id,i.id) WHERE i.tenant_id=p_tenant AND i.job_id=p_job AND coalesce(b.invoice_kind,'final')='final') THEN RAISE EXCEPTION 'FINAL_INVOICE_ALREADY_ISSUED'; END IF;
 party_snapshot:=app.require_current_job_parties(p_tenant,p_job);
 -- Resolve only after authorization, ownership, gates and replay returns.
 IF p_tenant='11111111-1111-4111-8111-111111111111'::uuid
  AND (current_database()='jobguard_synthetic_demo' OR (current_database()='jobguard_v2_local' AND app.v2_close_out_owner())) THEN
  -- Only a protected blank-firm binding can supply a saved name.
  IF app.current_firm_profile_key() IS NOT NULL THEN
   issuer_name:=coalesce(app.job_saved_firm_name(p_job),'Fictional Builder Ltd');
  END IF;
 END IF;
 INSERT INTO app.customer_invoice_sequence(id,tenant_id,next_number)VALUES(gen_random_uuid(),p_tenant,2)
 ON CONFLICT(tenant_id) DO UPDATE SET next_number=app.customer_invoice_sequence.next_number+1 RETURNING next_number-1 INTO n;
 number:='DEMO-CUST-'||lpad(n::text,6,'0');
 artifact:='Number: '||number||chr(10)||'Issue date: '||p_issued_on::text||chr(10)||
  'Issuer: '||issuer_name||' ['||p_tenant::text||']'||chr(10)||'Recipient: '||p_recipient||chr(10)||
  'Reference tax version: '||final_row.tax_policy_version||chr(10)||'Frozen final account: '||final_row.id::text||chr(10)||
  'Source hash: '||final_row.source_hash||chr(10)||
  'Net GBP: '||to_char(final_row.net_pence::numeric/100,'FM999999999990.00')||chr(10)||
  'VAT GBP: '||to_char(final_row.tax_pence::numeric/100,'FM999999999990.00')||chr(10)||
  'Total GBP: '||to_char(final_row.total_pence::numeric/100,'FM999999999990.00')||chr(10)||
  coalesce((SELECT string_agg(l.description||' | Net GBP: '||to_char(l.net_pence::numeric/100,'FM999999999990.00'),chr(10) ORDER BY l.ordinal,l.id)
   FROM app.final_account_line l WHERE l.tenant_id=p_tenant AND l.job_id=p_job AND l.final_account_revision_id=p_final_revision),'')||chr(10)||
  party_snapshot::text;

 -- Convert the exact approved snapshot to printable, wrapped rows (same ASCII fallback as quote PDFs).
 FOREACH pdf_raw IN ARRAY string_to_array(artifact,chr(10)) LOOP
  pdf_raw:=regexp_replace(pdf_raw,'[^ -~]','?','g');
  IF length(pdf_raw)=0 THEN pdf_rows:=array_append(pdf_rows,''); END IF;
  pdf_i:=1;
  WHILE pdf_i<=length(pdf_raw) LOOP
   pdf_rows:=array_append(pdf_rows,substr(pdf_raw,pdf_i,90)); pdf_i:=pdf_i+90;
  END LOOP;
 END LOOP;
 pdf_pages:=greatest(1,(cardinality(pdf_rows)+53)/54); pdf_font:=3+pdf_pages*2;
 pdf_objects:=ARRAY['<< /Type /Catalog /Pages 2 0 R >>',''];
 FOR pdf_page IN 1..pdf_pages LOOP
  pdf_i:=3+(pdf_page-1)*2; pdf_content:=pdf_i+1;
  pdf_kids:=pdf_kids||pdf_i::text||' 0 R ';
  pdf_stream:='BT /F1 8 Tf 40 790 Td 12 TL'||chr(10)||
   '(SYNTHETIC - NOT A REAL INVOICE) Tj'||chr(10)||
   'T* (Practice sandbox - synthetic data; nothing is sent or charged) Tj'||chr(10)||
   'T* (Not a real tax invoice) Tj';
  FOR pdf_j IN ((pdf_page-1)*54+1)..least(pdf_page*54,cardinality(pdf_rows)) LOOP
   pdf_line:=replace(replace(replace(pdf_rows[pdf_j],chr(92),chr(92)||chr(92)),'(',chr(92)||'('),')',chr(92)||')');
   pdf_stream:=pdf_stream||chr(10)||'T* ('||pdf_line||') Tj';
  END LOOP;
  pdf_stream:=pdf_stream||chr(10)||'ET';
  pdf_objects:=array_append(pdf_objects,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 '||pdf_font||' 0 R >> >> /Contents '||pdf_content||' 0 R >>');
  pdf_objects:=array_append(pdf_objects,'<< /Length '||octet_length(pdf_stream)||' >>'||chr(10)||'stream'||chr(10)||pdf_stream||chr(10)||'endstream');
 END LOOP;
 pdf_objects[2]:='<< /Type /Pages /Kids ['||pdf_kids||'] /Count '||pdf_pages||' >>';
 pdf_objects:=array_append(pdf_objects,'<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');
 artifact:='%PDF-1.4'||chr(10);
 FOR pdf_i IN 1..cardinality(pdf_objects) LOOP
  pdf_offsets:=array_append(pdf_offsets,octet_length(artifact)::bigint);
  artifact:=artifact||pdf_i||' 0 obj'||chr(10)||pdf_objects[pdf_i]||chr(10)||'endobj'||chr(10);
 END LOOP;
 pdf_xref:=octet_length(artifact);
 artifact:=artifact||'xref'||chr(10)||'0 '||(cardinality(pdf_objects)+1)||chr(10)||'0000000000 65535 f '||chr(10);
 FOR pdf_i IN 2..cardinality(pdf_offsets) LOOP
  artifact:=artifact||lpad(pdf_offsets[pdf_i]::text,10,'0')||' 00000 n '||chr(10);
 END LOOP;
 artifact:=artifact||'trailer << /Size '||(cardinality(pdf_objects)+1)||' /Root 1 0 R >>'||chr(10)||'startxref'||chr(10)||pdf_xref||chr(10)||'%%EOF';
 digest:=encode(public.digest(convert_to(artifact,'UTF8'),'sha256'),'hex');
 INSERT INTO app.decision(id,tenant_id,subject_type,subject_ref,action_type)VALUES(decision_id,p_tenant,'job',p_job::text,'final_account.issue');
 INSERT INTO app.decision_resolution(id,tenant_id,decision_id,resolution,actor_membership_id)VALUES(resolution_id,p_tenant,decision_id,'approved',p_actor);
 INSERT INTO app.action_authorization(id,tenant_id,decision_id,resolution_id,actor_membership_id,action_type,recipient,content_hash,aggregate_revision,amount_pence,currency,policy_version,expires_at)
 VALUES(authorization_id,p_tenant,decision_id,resolution_id,p_actor,'final_account.issue',p_recipient,digest,final_row.revision,final_row.total_pence,'GBP','candidate_m1_standard_v1',transaction_timestamp()+interval '5 minutes');
 INSERT INTO app.customer_invoice(id,tenant_id,job_id,final_account_revision_id,authorization_id,invoice_number,issued_on,issuer_details,tax_policy_version,currency,net_pence,tax_pence,total_pence,source_hash,pdf_sha256,pdf_bytes,synthetic,watermark)
 VALUES(new_invoice,p_tenant,p_job,p_final_revision,authorization_id,number,p_issued_on,jsonb_build_object('legalName',issuer_name,'runIdentity',p_tenant),final_row.tax_policy_version,'GBP',final_row.net_pence,final_row.tax_pence,final_row.total_pence,final_row.source_hash,digest,convert_to(artifact,'UTF8'),true,'SYNTHETIC - NOT A REAL INVOICE');
 INSERT INTO app.final_account_invoice_binding(tenant_id,job_id,invoice_id,invoice_kind,lock_id,revision_id,check_id) VALUES(p_tenant,p_job,new_invoice,'final',lock_row.id,p_final_revision,check_row.check_id);
 -- Mixed-sign lines share VAT by signed net; all-positive and zero-sum
 -- invoices retain their existing largest-remainder allocation.
 FOR item IN WITH source_lines AS(
 SELECT to_jsonb(l) value,l.net_pence::numeric net,sum(l.net_pence::numeric) OVER() signed_net,
 bool_or(l.net_pence<0) OVER() has_negative FROM app.final_account_line l
 WHERE l.tenant_id=p_tenant AND l.job_id=p_job AND l.final_account_revision_id=p_final_revision),
 weights AS(SELECT *,CASE WHEN signed_net>0 THEN net ELSE abs(net) END weight FROM source_lines),
 parts AS(SELECT *,CASE WHEN sum(weight) OVER()=0 THEN 0 ELSE floor(final_row.tax_pence::numeric*weight/sum(weight) OVER()) END base,
 CASE WHEN sum(weight) OVER()=0 THEN 0 ELSE mod(final_row.tax_pence::numeric*weight,sum(weight) OVER()) END remainder FROM weights),
 ranked AS(SELECT *,row_number() OVER(ORDER BY CASE WHEN signed_net>0 AND has_negative THEN net ELSE remainder END DESC,value->>'id') rank,
 count(*) FILTER(WHERE net>0) OVER() positive_count,final_row.tax_pence-sum(base) OVER() left_over FROM parts)
 SELECT value||jsonb_build_object('allocated_tax',base+CASE
 WHEN signed_net>0 AND has_negative THEN CASE WHEN net>0 THEN
  floor(left_over/positive_count)+CASE WHEN rank<=mod(left_over,positive_count) THEN 1 ELSE 0 END ELSE 0 END
 ELSE CASE WHEN rank<=left_over THEN 1 ELSE 0 END END) FROM ranked LOOP
  INSERT INTO app.final_account_invoiced_line(tenant_id,job_id,invoice_id,final_account_line_id,revision_id,scope_item_id,commercial_revision_id,line_kind,source_id,net_pence,tax_pence,gross_pence)
  VALUES(p_tenant,p_job,new_invoice,(item->>'id')::uuid,p_final_revision,(item->>'scope_item_id')::uuid,(item->>'commercial_revision_id')::uuid,item->>'line_kind',(item->>'source_id')::uuid,(item->>'net_pence')::bigint,(item->>'allocated_tax')::bigint,(item->>'net_pence')::bigint+(item->>'allocated_tax')::bigint);
 END LOOP;
 INSERT INTO app.customer_invoice_evidence(id,tenant_id,job_id,invoice_id,evidence_id,object_version_id,sha256,scope_item_id)
 SELECT gen_random_uuid(),p_tenant,p_job,new_invoice,evidence_id,object_version_id,sha256,scope_item_id FROM app.final_account_proof WHERE tenant_id=p_tenant AND final_account_revision_id=p_final_revision;
 INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,recipient,content_hash,immutable_content,aggregate_revision,amount_pence,currency,policy_version,authorization_expires_at,status,completed_at)
 VALUES(gen_random_uuid(),p_tenant,authorization_id,'fake_invoice_delivery','practice-invoice:'||new_invoice,'final_account.issue',p_recipient,digest,artifact,final_row.revision,final_row.total_pence,'GBP','candidate_m1_standard_v1',transaction_timestamp()+interval '5 minutes','succeeded',transaction_timestamp());
 INSERT INTO app.command_receipt(command_id,tenant_id,command_type,semantic_key,request_hash,status,result,actor_membership_id,completed_at)
 VALUES(p_command,p_tenant,'customer_invoice.issue','invoice:'||p_final_revision,request_digest,'succeeded',jsonb_build_object('invoiceId',new_invoice,'invoiceNumber',number,'pdfSha256',digest,'totalPence',final_row.total_pence,'sourceHash',final_row.source_hash,'outboxStatus','succeeded'),p_actor,transaction_timestamp());
 PERFORM app.append_final_lock_audit(gen_random_uuid(),p_actor,p_job,'customer_invoice.lock_bound_issued',jsonb_build_object('invoiceId',new_invoice,'lockId',lock_row.id,'checkId',check_row.check_id,'commandId',p_command),jsonb_build_object('pdf',digest));
 RETURN QUERY SELECT new_invoice,number,digest,final_row.total_pence,final_row.source_hash::text,'succeeded'::text;
END $$;

  -- app.issue_lock_bound_customer_invoice: main's latest body is packages/db/migrations/0764_practice_firm_name_invoice.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.issue_lock_bound_customer_invoice(p_tenant uuid,p_job uuid,p_revision uuid,p_actor uuid,p_command uuid,p_kind text,p_recipient text,p_issued_on date,p_source_hash text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE issuer_name text:='Fictional Builder Ltd'; lock_row app.final_account_lock; check_row record; final_row app.final_account_revision; prior app.command_receipt;
 lp5_claim jsonb; lp5_input jsonb;
 request_digest text; party_snapshot jsonb; n bigint; number text; artifact text; digest text; invoice_id uuid:=gen_random_uuid();
 decision_id uuid:=gen_random_uuid(); resolution_id uuid:=gen_random_uuid(); authorization_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid();
 net bigint; tax bigint; gross bigint; selected_lines jsonb; result jsonb; item jsonb;

 -- ASCII PDF 1.4 objects: offsets and lengths below are byte counts of the stored artifact.
 pdf_rows text[]:=ARRAY[]::text[]; pdf_objects text[]; pdf_offsets bigint[]:=ARRAY[0::bigint];
 pdf_raw text; pdf_line text; pdf_stream text; pdf_kids text:=''; pdf_xref bigint;
 pdf_page integer; pdf_pages integer; pdf_i integer; pdf_j integer; pdf_content integer; pdf_font integer;
BEGIN
 -- LP-6c identity only; existing permission and exact-approval checks follow.
 IF p_tenant IS DISTINCT FROM app.current_tenant() OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;

 PERFORM app.final_lock_require_owner(p_tenant,p_actor);
 PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 PERFORM app.final_lock_require_owner(p_tenant,p_actor);
 PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text||':'||p_job::text,130));
 IF p_kind IS NULL OR p_kind NOT IN ('final','supplementary') OR p_command IS NULL OR p_issued_on IS NULL OR p_issued_on NOT BETWEEN '0001-01-01'::date AND '9999-12-31'::date OR p_recipient IS NULL OR p_recipient !~ '^[^@ ]+@example\.invalid$' OR p_source_hash IS NULL OR p_source_hash !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'INVALID_FINAL_ACCOUNT_LOCK_INPUT'; END IF;
 lp5_input:=jsonb_build_object('command','IssueLockBoundInvoice','job',p_job,'revision',p_revision,'actor',p_actor,'kind',p_kind,'recipient',p_recipient,'issuedOn',p_issued_on,'sourceHash',p_source_hash);
 request_digest:=app.final_lock_hash(jsonb_build_object('command','IssueLockBoundInvoice','job',p_job,'revision',p_revision,'actor',p_actor,'kind',p_kind,'recipient',p_recipient,'issuedOn',p_issued_on,'sourceHash',p_source_hash));
 SELECT * INTO prior FROM app.command_receipt WHERE tenant_id=p_tenant AND command_id=p_command;
 IF FOUND THEN
 BEGIN
  lp5_claim:=app.begin_command('repository-command.v1',p_command,'IssueLockBoundInvoice',p_revision::text,
   jsonb_build_object('tenantId',p_tenant,'actorMembershipId',p_actor,'subjectType','job','subjectRef',p_job),'{}'::jsonb,
   jsonb_build_object('version','repository-command.v1','actorMembershipId',p_actor,'input',lp5_input,'legacyJson',app.final_lock_canonical(lp5_input)));
 EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT' USING ERRCODE='23505'; END;
 PERFORM app.final_check_require_invoice_actor(p_tenant,p_job,p_actor); RETURN (lp5_claim->'result'); END IF;
 -- Preserve CH-4-C refusal order for owners; session scope still gates replay and every new issue.
 PERFORM app.ch4_require_open(p_tenant,p_job);
 SELECT * INTO lock_row FROM app.final_account_lock WHERE tenant_id=p_tenant AND job_id=p_job;
 IF NOT FOUND THEN RAISE EXCEPTION 'FINAL_ACCOUNT_LOCK_REQUIRED'; END IF;
 SELECT * INTO check_row FROM app.require_authoritative_final_check(p_tenant,p_job);
 PERFORM app.final_check_require_invoice_actor(p_tenant,p_job,p_actor);
 SELECT * INTO final_row FROM app.final_account_revision WHERE tenant_id=p_tenant AND job_id=p_job AND id=p_revision AND source_hash=p_source_hash AND NOT issue_blocked;
 IF NOT FOUND THEN RAISE EXCEPTION 'STALE_OR_BLOCKED_FINAL_ACCOUNT' USING ERRCODE='40001'; END IF;
 IF final_row.baseline_quote_version_id<>lock_row.baseline_quote_version_id THEN RAISE EXCEPTION 'FINAL_INVOICE_REVISION_MISMATCH'; END IF;
 IF p_kind='final' AND p_revision<>lock_row.final_account_revision_id THEN
  IF NOT EXISTS(SELECT 1 FROM app.final_account_draft WHERE tenant_id=p_tenant AND job_id=p_job AND current_revision_id=p_revision) THEN RAISE EXCEPTION 'STALE_OR_BLOCKED_FINAL_ACCOUNT'; END IF;
  PERFORM app.j3_require_combined_revision(p_tenant,p_job,p_revision,lock_row.id);
 END IF;
 IF p_kind='final' AND EXISTS(SELECT 1 FROM app.customer_invoice i LEFT JOIN app.final_account_invoice_binding b ON(b.tenant_id,b.job_id,b.invoice_id)=(i.tenant_id,i.job_id,i.id) WHERE i.tenant_id=p_tenant AND i.job_id=p_job AND coalesce(b.invoice_kind,'final')='final') THEN RAISE EXCEPTION 'FINAL_INVOICE_ALREADY_ISSUED'; END IF;
 IF p_kind='supplementary' THEN
  IF p_revision=lock_row.final_account_revision_id OR NOT EXISTS(SELECT 1 FROM app.customer_invoice i LEFT JOIN app.final_account_invoice_binding b ON(b.tenant_id,b.job_id,b.invoice_id)=(i.tenant_id,i.job_id,i.id) WHERE i.tenant_id=p_tenant AND i.job_id=p_job AND coalesce(b.invoice_kind,'final')='final') THEN RAISE EXCEPTION 'SUPPLEMENTARY_INVOICE_BASE_REQUIRED'; END IF;
  IF NOT EXISTS(WITH RECURSIVE ancestors AS (SELECT id,previous_revision_id FROM app.final_account_revision WHERE tenant_id=p_tenant AND job_id=p_job AND id=p_revision
   UNION ALL SELECT r.id,r.previous_revision_id FROM app.final_account_revision r JOIN ancestors a ON r.id=a.previous_revision_id WHERE r.tenant_id=p_tenant AND r.job_id=p_job) SELECT 1 FROM ancestors WHERE id=lock_row.final_account_revision_id) THEN RAISE EXCEPTION 'FINAL_INVOICE_REVISION_MISMATCH'; END IF;
  IF NOT EXISTS(SELECT 1 FROM app.final_account_draft WHERE tenant_id=p_tenant AND job_id=p_job AND current_revision_id=p_revision) THEN RAISE EXCEPTION 'STALE_OR_BLOCKED_FINAL_ACCOUNT'; END IF;
  -- A replacement/removal is a correction, not a newly added catch line. Fail closed until explicitly corrected.
  IF EXISTS(SELECT 1 FROM app.customer_invoice i JOIN app.final_account_line old ON(old.tenant_id,old.job_id,old.final_account_revision_id)=(i.tenant_id,i.job_id,i.final_account_revision_id)
   LEFT JOIN app.final_account_invoice_binding binding ON(binding.tenant_id,binding.job_id,binding.invoice_id)=(i.tenant_id,i.job_id,i.id)
   WHERE i.tenant_id=p_tenant AND i.job_id=p_job AND coalesce(binding.invoice_kind,'final') IN ('final','supplementary')
   AND NOT EXISTS(SELECT 1 FROM app.final_account_line current_line WHERE current_line.tenant_id=p_tenant AND current_line.job_id=p_job AND current_line.final_account_revision_id=p_revision
    AND (current_line.line_kind,current_line.source_id,current_line.commercial_revision_id,current_line.scope_item_id,current_line.net_pence)=(old.line_kind,old.source_id,old.commercial_revision_id,old.scope_item_id,old.net_pence))) THEN RAISE EXCEPTION 'INVOICE_SOURCE_CORRECTION_REQUIRED'; END IF;
 END IF;
 -- Account lines retain immutable commercial source identity across account revisions.
 SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'),coalesce(sum(l.net_pence),0) INTO selected_lines,net FROM app.final_account_line l
 WHERE l.tenant_id=p_tenant AND l.job_id=p_job AND l.final_account_revision_id=p_revision AND (
 p_kind='final' OR (NOT EXISTS(SELECT 1 FROM app.final_account_invoiced_line b WHERE b.tenant_id=p_tenant AND b.job_id=p_job AND b.line_kind=l.line_kind AND b.source_id=l.source_id AND b.commercial_revision_id=l.commercial_revision_id)
 AND NOT EXISTS(SELECT 1 FROM app.customer_invoice i JOIN app.final_account_line old ON(old.tenant_id,old.job_id,old.final_account_revision_id)=(i.tenant_id,i.job_id,i.final_account_revision_id)
 WHERE i.tenant_id=p_tenant AND i.job_id=p_job AND NOT EXISTS(SELECT 1 FROM app.final_account_invoice_binding b WHERE(b.tenant_id,b.job_id,b.invoice_id)=(i.tenant_id,i.job_id,i.id))
 AND old.line_kind=l.line_kind AND old.source_id=l.source_id AND old.commercial_revision_id=l.commercial_revision_id)));
 IF jsonb_array_length(selected_lines)=0 OR net<0 OR net>1000000000000 THEN RAISE EXCEPTION 'INVOICE_AMOUNT_INVALID'; END IF;
 -- Same exact positive standard-rate candidate expression as merged 0028; no float arithmetic.
 tax:=(net+2)/5; gross:=net+tax;
 IF gross>1000000000000 THEN RAISE EXCEPTION 'INVOICE_AMOUNT_INVALID'; END IF;
 IF p_kind='final' AND ROW(net,tax,gross) IS DISTINCT FROM ROW(final_row.net_pence,final_row.tax_pence,final_row.total_pence) THEN RAISE EXCEPTION 'FINAL_ACCOUNT_TOTAL_MISMATCH'; END IF;
 party_snapshot:=app.require_current_job_parties(p_tenant,p_job);
 BEGIN
  lp5_claim:=app.begin_command('repository-command.v1',p_command,'IssueLockBoundInvoice',p_revision::text,
   jsonb_build_object('tenantId',p_tenant,'actorMembershipId',p_actor,'subjectType','job','subjectRef',p_job),'{}'::jsonb,
   jsonb_build_object('version','repository-command.v1','actorMembershipId',p_actor,'input',lp5_input,'legacyJson',app.final_lock_canonical(lp5_input)));
 EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT' USING ERRCODE='23505'; END;
 IF (lp5_claim->>'kind')='replay' THEN PERFORM app.final_check_require_invoice_actor(p_tenant,p_job,p_actor); RETURN (lp5_claim->'result'); END IF;
 -- Resolve only after authorization, ownership, gates and replay returns.
 IF p_tenant='11111111-1111-4111-8111-111111111111'::uuid
  AND (current_database()='jobguard_synthetic_demo' OR (current_database()='jobguard_v2_local' AND app.v2_close_out_owner())) THEN
  -- Only a protected blank-firm binding can supply a saved name.
  IF app.current_firm_profile_key() IS NOT NULL THEN
   issuer_name:=coalesce(app.job_saved_firm_name(p_job),'Fictional Builder Ltd');
  END IF;
 END IF;
 INSERT INTO app.customer_invoice_sequence(id,tenant_id,next_number) VALUES(gen_random_uuid(),p_tenant,2) ON CONFLICT(tenant_id) DO UPDATE SET next_number=app.customer_invoice_sequence.next_number+1 RETURNING next_number-1 INTO n;
 number:='DEMO-CUST-'||lpad(n::text,6,'0');
 artifact:='Number: '||number||chr(10)||'Issue date: '||p_issued_on::text||chr(10)||
  'Issuer: '||issuer_name||' ['||p_tenant::text||']'||chr(10)||'Recipient: '||p_recipient||chr(10)||
  'Reference tax version: '||final_row.tax_policy_version||chr(10)||'Frozen final account: '||final_row.id::text||chr(10)||
  'Source hash: '||final_row.source_hash||chr(10)||
  'Lock: '||lock_row.id::text||chr(10)||'Kind: '||p_kind||chr(10)||
  'Net GBP: '||to_char(net::numeric/100,'FM999999999990.00')||chr(10)||
  'VAT GBP: '||to_char(tax::numeric/100,'FM999999999990.00')||chr(10)||
  'Total GBP: '||to_char(gross::numeric/100,'FM999999999990.00')||chr(10)||
  coalesce((SELECT string_agg((l->>'description')||' | Net GBP: '||to_char((l->>'net_pence')::numeric/100,'FM999999999990.00'),chr(10) ORDER BY (l->>'ordinal')::integer,l->>'id')
   FROM jsonb_array_elements(selected_lines) l),'')||chr(10)||party_snapshot::text;

 -- Convert the exact approved snapshot to printable, wrapped rows (same ASCII fallback as quote PDFs).
 FOREACH pdf_raw IN ARRAY string_to_array(artifact,chr(10)) LOOP
  pdf_raw:=regexp_replace(pdf_raw,'[^ -~]','?','g');
  IF length(pdf_raw)=0 THEN pdf_rows:=array_append(pdf_rows,''); END IF;
  pdf_i:=1;
  WHILE pdf_i<=length(pdf_raw) LOOP
   pdf_rows:=array_append(pdf_rows,substr(pdf_raw,pdf_i,90)); pdf_i:=pdf_i+90;
  END LOOP;
 END LOOP;
 pdf_pages:=greatest(1,(cardinality(pdf_rows)+53)/54); pdf_font:=3+pdf_pages*2;
 pdf_objects:=ARRAY['<< /Type /Catalog /Pages 2 0 R >>',''];
 FOR pdf_page IN 1..pdf_pages LOOP
  pdf_i:=3+(pdf_page-1)*2; pdf_content:=pdf_i+1;
  pdf_kids:=pdf_kids||pdf_i::text||' 0 R ';
  pdf_stream:='BT /F1 8 Tf 40 790 Td 12 TL'||chr(10)||
   '(SYNTHETIC - NOT A REAL INVOICE) Tj'||chr(10)||
   'T* (Practice sandbox - synthetic data; nothing is sent or charged) Tj'||chr(10)||
   'T* (Not a real tax invoice) Tj';
  FOR pdf_j IN ((pdf_page-1)*54+1)..least(pdf_page*54,cardinality(pdf_rows)) LOOP
   pdf_line:=replace(replace(replace(pdf_rows[pdf_j],chr(92),chr(92)||chr(92)),'(',chr(92)||'('),')',chr(92)||')');
   pdf_stream:=pdf_stream||chr(10)||'T* ('||pdf_line||') Tj';
  END LOOP;
  pdf_stream:=pdf_stream||chr(10)||'ET';
  pdf_objects:=array_append(pdf_objects,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 '||pdf_font||' 0 R >> >> /Contents '||pdf_content||' 0 R >>');
  pdf_objects:=array_append(pdf_objects,'<< /Length '||octet_length(pdf_stream)||' >>'||chr(10)||'stream'||chr(10)||pdf_stream||chr(10)||'endstream');
 END LOOP;
 pdf_objects[2]:='<< /Type /Pages /Kids ['||pdf_kids||'] /Count '||pdf_pages||' >>';
 pdf_objects:=array_append(pdf_objects,'<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');
 artifact:='%PDF-1.4'||chr(10);
 FOR pdf_i IN 1..cardinality(pdf_objects) LOOP
  pdf_offsets:=array_append(pdf_offsets,octet_length(artifact)::bigint);
  artifact:=artifact||pdf_i||' 0 obj'||chr(10)||pdf_objects[pdf_i]||chr(10)||'endobj'||chr(10);
 END LOOP;
 pdf_xref:=octet_length(artifact);
 artifact:=artifact||'xref'||chr(10)||'0 '||(cardinality(pdf_objects)+1)||chr(10)||'0000000000 65535 f '||chr(10);
 FOR pdf_i IN 2..cardinality(pdf_offsets) LOOP
  artifact:=artifact||lpad(pdf_offsets[pdf_i]::text,10,'0')||' 00000 n '||chr(10);
 END LOOP;
 artifact:=artifact||'trailer << /Size '||(cardinality(pdf_objects)+1)||' /Root 1 0 R >>'||chr(10)||'startxref'||chr(10)||pdf_xref||chr(10)||'%%EOF';
 digest:=encode(sha256(convert_to(artifact,'UTF8')),'hex');
 INSERT INTO app.decision(id,tenant_id,subject_type,subject_ref,action_type) VALUES(decision_id,p_tenant,'job',p_job::text,'final_account.issue');
 INSERT INTO app.decision_resolution(id,tenant_id,decision_id,resolution,actor_membership_id) VALUES(resolution_id,p_tenant,decision_id,'approved',p_actor);
 INSERT INTO app.action_authorization(id,tenant_id,decision_id,resolution_id,actor_membership_id,action_type,recipient,content_hash,aggregate_revision,amount_pence,currency,policy_version,expires_at)
 VALUES(authorization_id,p_tenant,decision_id,resolution_id,p_actor,'final_account.issue',p_recipient,digest,final_row.revision,gross,'GBP','candidate_m1_standard_v1',transaction_timestamp()+interval '5 minutes');
 INSERT INTO app.customer_invoice(id,tenant_id,job_id,final_account_revision_id,authorization_id,invoice_number,issued_on,issuer_details,tax_policy_version,currency,net_pence,tax_pence,total_pence,source_hash,pdf_sha256,pdf_bytes,synthetic,watermark)
 VALUES(invoice_id,p_tenant,p_job,p_revision,authorization_id,number,p_issued_on,jsonb_build_object('legalName',issuer_name,'runIdentity',p_tenant),final_row.tax_policy_version,'GBP',net,tax,gross,final_row.source_hash,digest,convert_to(artifact,'UTF8'),true,'SYNTHETIC - NOT A REAL INVOICE');
 INSERT INTO app.final_account_invoice_binding(tenant_id,job_id,invoice_id,invoice_kind,lock_id,revision_id,check_id) VALUES(p_tenant,p_job,invoice_id,p_kind,lock_row.id,p_revision,check_row.check_id);
 -- Mixed-sign lines share VAT by signed net; all-positive and zero-sum
 -- invoices retain their existing largest-remainder allocation.
 FOR item IN WITH source_lines AS(
 SELECT value,(value->>'net_pence')::numeric line_net,sum((value->>'net_pence')::numeric) OVER() signed_net,
 bool_or((value->>'net_pence')::bigint<0) OVER() has_negative FROM jsonb_array_elements(selected_lines)),
 weights AS(SELECT *,CASE WHEN signed_net>0 THEN line_net ELSE abs(line_net) END weight FROM source_lines),
 parts AS(SELECT *,CASE WHEN sum(weight) OVER()=0 THEN 0 ELSE floor(tax::numeric*weight/sum(weight) OVER()) END base,
 CASE WHEN sum(weight) OVER()=0 THEN 0 ELSE mod(tax::numeric*weight,sum(weight) OVER()) END remainder FROM weights),
 ranked AS(SELECT *,row_number() OVER(ORDER BY CASE WHEN signed_net>0 AND has_negative THEN line_net ELSE remainder END DESC,value->>'id') rank,
 count(*) FILTER(WHERE line_net>0) OVER() positive_count,tax-sum(base) OVER() left_over FROM parts)
 SELECT value||jsonb_build_object('allocated_tax',base+CASE
 WHEN signed_net>0 AND has_negative THEN CASE WHEN line_net>0 THEN
  floor(left_over/positive_count)+CASE WHEN rank<=mod(left_over,positive_count) THEN 1 ELSE 0 END ELSE 0 END
 ELSE CASE WHEN rank<=left_over THEN 1 ELSE 0 END END) FROM ranked LOOP
  INSERT INTO app.final_account_invoiced_line(tenant_id,job_id,invoice_id,final_account_line_id,revision_id,scope_item_id,commercial_revision_id,line_kind,source_id,net_pence,tax_pence,gross_pence)
  VALUES(p_tenant,p_job,invoice_id,(item->>'id')::uuid,p_revision,(item->>'scope_item_id')::uuid,(item->>'commercial_revision_id')::uuid,item->>'line_kind',(item->>'source_id')::uuid,(item->>'net_pence')::bigint,(item->>'allocated_tax')::bigint,(item->>'net_pence')::bigint+(item->>'allocated_tax')::bigint);
 END LOOP;
 INSERT INTO app.customer_invoice_evidence(id,tenant_id,job_id,invoice_id,evidence_id,object_version_id,sha256,scope_item_id)
 SELECT gen_random_uuid(),p_tenant,p_job,invoice_id,evidence_id,object_version_id,sha256,scope_item_id FROM app.final_account_proof WHERE tenant_id=p_tenant AND job_id=p_job AND final_account_revision_id=p_revision;
 INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,recipient,content_hash,immutable_content,aggregate_revision,amount_pence,currency,policy_version,authorization_expires_at,status,completed_at)
 VALUES(gen_random_uuid(),p_tenant,authorization_id,'fake_invoice_delivery','lock-invoice:'||invoice_id,'final_account.issue',p_recipient,digest,artifact,final_row.revision,gross,'GBP','candidate_m1_standard_v1',transaction_timestamp()+interval '5 minutes','succeeded',transaction_timestamp());
 result:=jsonb_build_object('invoiceId',invoice_id,'invoiceNumber',number,'pdfSha256',digest,'netPence',net,'taxPence',tax,'totalPence',gross,'sourceHash',p_source_hash,'invoiceKind',p_kind,'lockId',lock_row.id);
 PERFORM app.lp5_bind_effect(p_command,authorization_id,'lock_invoice',jsonb_build_object('invoiceId',invoice_id));
 PERFORM app.append_final_lock_audit(audit_id,p_actor,p_job,'customer_invoice.lock_bound_issued',jsonb_build_object('invoiceId',invoice_id,'lockId',lock_row.id,'checkId',check_row.check_id,'commandId',p_command),jsonb_build_object('pdf',digest));
 RETURN app.complete_command(p_command,'{}'::jsonb);
END $$;

  -- app.job_proof_authority: main's latest body is packages/db/migrations/0734_job_proof_statement.sql. Only its two session-digest calls differ: V2's resolver replaces app.job_proof_session_digest().
CREATE OR REPLACE FUNCTION app.job_proof_authority(j uuid,locking boolean DEFAULT false) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE b jsonb:=app.bound_context_reader(); t uuid:=(b->>'tenant_id')::uuid; a uuid:=(b->>'actor_id')::uuid; d text; owned boolean;
BEGIN
 IF b IS NULL OR t IS NULL OR a IS NULL
  OR t IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
 THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 d:=app.v2_job_proof_session_digest();
 IF d IS NOT NULL THEN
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
 END IF;
 IF NOT owned THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='42501'; END IF;
 IF locking THEN
  -- Keep the job share lock before proof serialization, matching live writers
  -- and avoiding inversion with Final Check's existing job update lock.
  PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('job-proof:'||t::text||':'||j::text,0));
  PERFORM 1 FROM app.membership WHERE tenant_id=t AND id=a FOR SHARE;
 END IF;
 -- Separate statements recheck after waits; every replay follows the same checks.
 IF b IS DISTINCT FROM app.bound_context_reader() OR d IS DISTINCT FROM app.v2_job_proof_session_digest()
  OR NOT EXISTS(SELECT 1 FROM app.membership m WHERE m.tenant_id=t AND m.id=a
   AND m.role='owner' AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
   AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE r.tenant_id=t AND r.membership_id=a))
 THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

END
$v2$;
COMMIT;
