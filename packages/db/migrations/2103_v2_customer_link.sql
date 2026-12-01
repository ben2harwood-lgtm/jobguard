-- Q99 / V2-CUST-LINK (migration 2103). The V2 rehearsal issues a practice customer link, and the customer
-- signs in, reads the room-layout quote and accepts it.
-- Main's six customer-link routines refuse every database except jobguard_synthetic_demo. Inside the V2 database
-- only, this migration redefines them with main's own latest body, and the one change is that predicate:
-- jobguard_v2_local is also allowed, and there only for the shared practice tenant (1111...). Every other line,
-- owner, SECURITY DEFINER, search_path and grant stays main's (CREATE OR REPLACE keeps the owner and grants).
-- Parity test: "Q99 parity" in tools/v2/seed.integration.test.mjs and tools/v2-customer-link.test.mjs.
-- The six (dry-check, 30 Nov): issue (demo_issue_customer_link), sign-in, read and sign-out
-- (customer_portal_use, lp11_open_customer_scope), quote read and accept (customer_portal_quote), and the extra
-- client sign-in that main's sign-in tries first and that must hand over (extra_customer_use,
-- lp11_open_extra_customer). app.customer_portal_issuer is left alone: the practice link never calls it.
-- Issuing builder (desktop review P1 #1, round 1): a linked V2 builder acts through the shared practice
-- membership, so main's grant check can't see that builder leave. Each V2 grant records the issuing builder's own
-- owner membership from the builder's verified linked credential, and customer_portal_current (main's body plus one
-- appended conjunct) rechecks it on every sign-in, read and acceptance. A grant with no recorded builder refuses.
-- Round 2: one least-privilege owner (jobguard_v2_link_issuer) for the issuer objects, applied only by the V2
-- administrator pass; a lock-free recheck; and app.v2_customer_link_revoke for the builder's own withdrawal.
-- Main's databases: a no-op. Main's migration files are not changed.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it. The shared migration runner (jobguard_migration) skips
  -- it on a fresh and on an upgraded rehearsal alike, so every object has the same owner on both paths.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

  -- app.demo_issue_customer_link: main's latest body is packages/db/migrations/0749_lp6d_remaining_routines.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.demo_issue_customer_link(t uuid,j uuid,c uuid,session_digest text,link_digest text,content text) RETURNS uuid
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR t IS DISTINCT FROM app.current_tenant()
  OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,app.current_tenant())) IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE actor record; m app.membership; b app.job_party_binding; recipient text; g uuid:=gen_random_uuid(); o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); r uuid:=gen_random_uuid(); a uuid:=gen_random_uuid(); ts timestamptz; hash text; own_quote boolean; document_id uuid; doc app.quote_document_version;
BEGIN
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) THEN RAISE EXCEPTION 'SYNTHETIC_MODE_REQUIRED' USING ERRCODE='42501'; END IF;
 own_quote:=NOT EXISTS(SELECT 1 FROM app.final_account_lock WHERE tenant_id=t AND job_id=j);
 IF own_quote THEN
  SELECT membership_id AS member_id,identity_user_id AS user_id INTO actor FROM app.authenticate_practice_session(session_digest,t);
  IF actor.member_id IS NULL OR app.current_tenant() IS DISTINCT FROM t OR app.current_actor() IS DISTINCT FROM actor.member_id
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 ELSE
  SELECT * INTO actor FROM app.final_check_builder(t,j,session_digest);
  -- Preserve the prepared post-lock issuer and its restrictions.
  IF t<>'11111111-1111-4111-8111-111111111111'::uuid OR NOT EXISTS(
   SELECT 1 FROM app.extra_origin WHERE tenant_id=t AND job_id=j AND kind='jobguard_catch')
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
 SELECT * INTO m FROM app.membership WHERE tenant_id=t AND id=actor.member_id AND role='owner' AND revoked_at IS NULL AND(expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE;
 IF m.id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
 -- Recheck authenticated owner/session and immutable creator after lock waits.
 IF own_quote THEN
  PERFORM 1 FROM app.quote_draft WHERE tenant_id=t AND job_id=j FOR SHARE;
  PERFORM 1 FROM control_plane.practice_session WHERE token_digest=session_digest FOR SHARE;
  IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(session_digest,t) s
    WHERE s.membership_id=m.id AND s.identity_user_id=m.identity_user_id)
   OR app.current_actor() IS DISTINCT FROM m.id OR app.current_tenant() IS DISTINCT FROM t
   OR NOT EXISTS(SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest
    AND provenance='system_generated_quote' AND status='quoting')
   OR EXISTS(SELECT 1 FROM app.final_account_lock WHERE tenant_id=t AND job_id=j)
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT bnd.* INTO b FROM app.job_party_current pc JOIN app.job_party_binding bnd ON(bnd.tenant_id,bnd.job_id,bnd.id)=(pc.tenant_id,pc.job_id,pc.binding_id)
 WHERE pc.tenant_id=t AND pc.job_id=j AND bnd.customer_id=c FOR SHARE OF pc;
 IF own_quote AND (app.current_tenant() IS DISTINCT FROM t OR app.current_actor() IS DISTINCT FROM m.id)
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT lower(payload->>'email') INTO recipient FROM app.customer_revision WHERE tenant_id=t AND id=b.customer_revision_id;
 IF b.id IS NULL OR recipient IS NULL OR recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.invalid$' OR link_digest IS NULL OR link_digest !~ '^[a-f0-9]{64}$'
  OR content IS NULL OR length(content)>4096 THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF own_quote THEN
  IF content IS NULL OR content !~ ('^customer-quote-signin-reference\.v1:'||t::text||'/'||j::text||'/'||c::text||'/[a-f0-9-]{36}/[A-Za-z0-9_-]{43}$')
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  document_id:=split_part(content,'/',4)::uuid;
  -- Persist the same independent delivery reference used to derive the transient bearer.
  content:='customer-signin-reference.v1:'||t::text||'/'||j::text||'/'||c::text||'/'||split_part(content,'/',5);
  SELECT q.* INTO doc FROM app.quote_document_version q
   JOIN app.quote_draft draft ON(draft.tenant_id,draft.job_id,draft.current_revision_id)=(q.tenant_id,q.job_id,q.quote_revision_id)
   WHERE q.tenant_id=t AND q.job_id=j AND q.id=document_id
    AND q.snapshot->'jobParties'->>'bindingId'=b.id::text
    AND q.snapshot->'jobParties'->>'customerRevisionId'=b.customer_revision_id::text
    AND lower(q.snapshot->'customer'->>'email')=recipient
    AND EXISTS(SELECT 1 FROM app.quote_send s WHERE s.tenant_id=t AND s.job_id=j AND s.document_id=q.id AND s.content_hash=q.content_hash)
    AND NOT EXISTS(SELECT 1 FROM app.quote_document_version newer WHERE newer.tenant_id=t AND newer.job_id=j AND newer.document_version>q.document_version)
    AND NOT EXISTS(SELECT 1 FROM app.acceptance_event e WHERE e.tenant_id=t AND e.job_id=j AND e.document_id=q.id AND e.kind='superseded');
  IF doc.id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 ELSE
 -- Preserve exact legacy path validation for existing synthetic callers, but never persist a credential.
 IF content ~ ('^/customer/sign-in#'||t::text||'/'||j::text||'/'||c::text||'/[A-Za-z0-9_-]{43}$') THEN
  content:='customer-signin-redacted.v1:'||encode(sha256(convert_to(content,'UTF8')),'hex');
 ELSE
  -- Same non-credential reference boundary as 0533's identity.customer_portal_issue.
  IF content !~ ('^customer-signin-reference\.v1:'||t::text||'/'||j::text||'/'||c::text||'/[A-Za-z0-9_-]{43}$') THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 END IF;
 END IF;
 ts:=clock_timestamp();
 IF EXISTS(SELECT 1 FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND issued_at>ts-interval '1 minute') THEN RAISE EXCEPTION 'CUSTOMER_LINK_RATE_LIMITED' USING ERRCODE='P0001'; END IF;
 UPDATE app.action_outbox SET status='cancelled',updated_at=ts WHERE tenant_id=t AND id IN(SELECT outbox_id FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j) AND status IN('pending','retryable');
 UPDATE app.customer_portal_grant SET revoked_at=ts WHERE tenant_id=t AND job_id=j AND revoked_at IS NULL;
 hash:=encode(sha256(convert_to(content,'UTF8')),'hex');
 INSERT INTO app.decision(id,tenant_id,subject_type,subject_ref,action_type) VALUES(d,t,'customer_portal',g::text,'customer_portal.signin.send');
 INSERT INTO app.decision_resolution(id,tenant_id,decision_id,resolution,actor_membership_id) VALUES(r,t,d,'approved',m.id);
 INSERT INTO app.action_authorization(id,tenant_id,decision_id,resolution_id,actor_membership_id,action_type,recipient,content_hash,aggregate_revision,policy_version,expires_at)
 VALUES(a,t,d,r,m.id,'customer_portal.signin.send',recipient,hash,b.revision,'customer-signin.synthetic.v1',ts+interval '10 minutes');
 INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,recipient,content_hash,immutable_content,aggregate_revision,policy_version,authorization_expires_at)
 VALUES(o,t,a,'fake_email','customer-signin:'||g::text,'customer_portal.signin.send',recipient,hash,content,b.revision,'customer-signin.synthetic.v1',ts+interval '10 minutes');
 INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,issuer_membership_id,outbox_id,issued_at,expires_at,quote_document_id,quote_document_version,quote_document_hash)
 VALUES(t,g,m.account_id,j,c,b.id,b.customer_revision_id,link_digest,m.id,o,ts,ts+interval '10 minutes',document_id,doc.document_version,doc.content_hash);
 IF NOT app.customer_portal_current((SELECT x FROM app.customer_portal_grant x WHERE tenant_id=t AND id=g)) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM app.customer_portal_audit(t,g,'issued');
 RETURN g;
END;
END
$$;

  -- identity.customer_portal_use: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION identity.customer_portal_use(t uuid,j uuid,c uuid,digest text,session_digest text,operation text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g app.customer_portal_grant; s app.customer_portal_session; ts timestamptz; sid uuid:=gen_random_uuid(); opened boolean;
BEGIN
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) OR operation NOT IN('redeem','resolve','signout') OR operation IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM set_config('app.tenant_id',t::text,true);
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
 opened:=app.lp11_open_customer_scope(t,j,c,digest,operation,sid);
 IF operation='redeem' THEN
  SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest FOR UPDATE;
 ELSE
  SELECT * INTO s FROM app.customer_portal_session WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest FOR UPDATE;
  SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=t AND id=s.grant_id FOR UPDATE;
 END IF;
 IF g.id IS NOT NULL THEN PERFORM app.lp11_customer_sponsor(g.id,g.issuer_membership_id); END IF;
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
 -- Lock current party before the final authority/clock check; stale authority never survives a wait.
 PERFORM 1 FROM app.job_party_current WHERE tenant_id=t AND job_id=j FOR SHARE;
 PERFORM 1 FROM app.quote_draft WHERE tenant_id=t AND job_id=j FOR SHARE;
 IF g.quote_document_id IS NOT NULL THEN
  -- Fence a blank-firm reset through commit; recheck expiry/revocation below.
  PERFORM 1 FROM control_plane.practice_session p JOIN app.job own_job ON own_job.practice_session_digest=p.token_digest
   WHERE own_job.tenant_id=t AND own_job.id=j FOR SHARE OF p;
 END IF;
 ts:=clock_timestamp();
 IF g.id IS NULL OR NOT app.customer_portal_current(g) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF operation='redeem' THEN
  IF g.consumed_at IS NOT NULL OR g.expires_at<=ts OR session_digest IS NULL OR session_digest !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  UPDATE app.customer_portal_grant SET consumed_at=ts WHERE tenant_id=t AND id=g.id;
  INSERT INTO app.customer_portal_session(tenant_id,id,job_id,customer_id,grant_id,token_digest,issued_at,expires_at) VALUES(t,sid,j,c,g.id,session_digest,ts,ts+interval '1 hour');
  PERFORM app.customer_portal_audit(t,sid,'signed_in');
 ELSIF s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at<=ts THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 ELSIF operation='signout' THEN
  UPDATE app.customer_portal_session SET revoked_at=ts WHERE tenant_id=t AND id=s.id;
  PERFORM app.customer_portal_audit(t,s.id,'signed_out');
 END IF;
 IF opened THEN PERFORM app.lp11_close_customer_scope(); END IF;
 RETURN jsonb_build_object('version','customer-session.v1','jobId',j,'customerId',c,'companyId',g.company_id);
END $$;

  -- identity.customer_portal_quote: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION identity.customer_portal_quote(t uuid,j uuid,c uuid,digest text,cmd jsonb) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job app.job; d app.quote_document_version; s app.customer_portal_session; g app.customer_portal_grant;
 prior app.customer_quote_approval; aid uuid:=gen_random_uuid(); eid uuid:=gen_random_uuid(); previous_id uuid; previous_seq integer;
 result jsonb; target jsonb; ts timestamptz;
BEGIN
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) OR cmd IS NULL OR jsonb_typeof(cmd)<>'object'
  OR cmd->>'jobId' IS DISTINCT FROM j::text OR cmd->>'version' IS NULL
  OR cmd->>'version' NOT IN('customer-quote-read.v1','customer-quote-acceptance.v1')
 THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM set_config('app.tenant_id',t::text,true);
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
 PERFORM app.lp11_open_customer_scope(t,j,c,digest,'resolve');
 -- Authenticate before touching a requested job. Then use 0155's job lock and
 -- the draft lock used by saveDraft, and recheck authority/clock after any wait.
 PERFORM identity.customer_portal_use(t,j,c,digest,NULL,'resolve');
 SELECT * INTO job FROM app.job WHERE tenant_id=t AND id=j FOR UPDATE;
 PERFORM 1 FROM app.quote_draft WHERE tenant_id=t AND job_id=j FOR SHARE;
 PERFORM identity.customer_portal_use(t,j,c,digest,NULL,'resolve');
 SELECT * INTO s FROM app.customer_portal_session WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest;
 SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=t AND id=s.grant_id;
 IF cmd->>'version'='customer-quote-read.v1' THEN
  IF cmd<>jsonb_build_object('version','customer-quote-read.v1','jobId',j::text) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 ELSE
  target:=cmd->'target';
  IF cmd IS DISTINCT FROM jsonb_build_object('version','customer-quote-acceptance.v1','commandId',(cmd->>'commandId')::uuid::text,'jobId',j::text,'expectedJobRevision',(cmd->>'expectedJobRevision')::integer,'target',jsonb_build_object('kind','quote','id',(target->>'id')::uuid::text,'revision',(target->>'revision')::integer,'hash',target->>'hash'))
   OR (cmd->>'commandId') IS NULL OR cmd->>'expectedJobRevision' IS NULL OR (cmd->>'expectedJobRevision')::integer<1
   OR target->>'id' IS NULL OR target->>'revision' IS NULL OR (target->>'revision')::integer<1 OR target->>'hash' IS NULL OR target->>'hash' !~ '^[a-f0-9]{64}$'
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||(cmd->>'commandId'),388));
  PERFORM identity.customer_portal_use(t,j,c,digest,NULL,'resolve');
  SELECT * INTO prior FROM app.customer_quote_approval WHERE tenant_id=t AND command_id=(cmd->>'commandId')::uuid;
  IF prior.command_id IS NOT NULL THEN
   IF prior.job_id<>j OR prior.customer_id<>c OR prior.command<>cmd THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   PERFORM app.lp11_close_customer_scope();
   RETURN prior.result;
  END IF;
 END IF;
 -- Only the latest issued document, from the current quote revision AND current customer binding.
 SELECT doc.* INTO d FROM app.quote_document_version doc
 JOIN app.quote_revision qr ON(qr.tenant_id,qr.job_id,qr.id)=(doc.tenant_id,doc.job_id,doc.quote_revision_id)
 JOIN app.quote_draft draft ON(draft.tenant_id,draft.job_id,draft.current_revision_id)=(qr.tenant_id,qr.job_id,qr.id)
 WHERE doc.tenant_id=t AND doc.job_id=j AND (g.quote_document_id IS NULL OR doc.id=g.quote_document_id)
 AND doc.snapshot->'jobParties'->>'bindingId'=g.party_binding_id::text
 AND doc.snapshot->'jobParties'->>'customerRevisionId'=g.customer_revision_id::text
 AND EXISTS(SELECT 1 FROM app.quote_send send WHERE send.tenant_id=t AND send.job_id=j AND send.document_id=doc.id AND send.content_hash=doc.content_hash)
 AND NOT EXISTS(SELECT 1 FROM app.quote_document_version newer WHERE newer.tenant_id=t AND newer.job_id=j AND newer.document_version>doc.document_version)
 AND NOT EXISTS(SELECT 1 FROM app.acceptance_event e WHERE e.tenant_id=t AND e.job_id=j AND e.document_id=doc.id AND e.kind='superseded')
 ORDER BY doc.document_version DESC LIMIT 1;
 IF cmd->>'version'='customer-quote-read.v1' THEN
  PERFORM app.lp11_close_customer_scope();
  RETURN jsonb_build_object('version','customer-quote-view.v1','jobId',j,'jobRevision',job.revision,'status',job.status,'quote',
   CASE WHEN d.id IS NULL THEN NULL ELSE jsonb_build_object('id',d.id,'revision',d.document_version,'hash',d.content_hash,'document',d.snapshot) END);
 END IF;
 IF d.id IS NULL OR job.status<>'quoting' OR job.revision<>(cmd->>'expectedJobRevision')::integer
  OR d.id<>(target->>'id')::uuid OR d.document_version<>(target->>'revision')::integer OR d.content_hash<>target->>'hash'
 THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- Preserve 0155's cancellation, reacceptance and billing guards, using its latest body.
 SELECT a.id,coalesce(qs.acceptance_sequence,1) INTO previous_id,previous_seq FROM app.quote_acceptance a
 LEFT JOIN app.quote_acceptance_sequence qs ON qs.tenant_id=a.tenant_id AND qs.acceptance_id=a.id
 WHERE a.tenant_id=t AND a.job_id=j AND a.document_id=d.id
 ORDER BY coalesce(qs.acceptance_sequence,1) DESC,a.recorded_at DESC,a.id DESC LIMIT 1;
 IF previous_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.acceptance_event e WHERE e.tenant_id=t AND e.job_id=j AND e.document_id=d.id AND e.kind='acceptance_cancelled' AND e.acceptance_id=previous_id)
   OR EXISTS(SELECT 1 FROM app.customer_invoice WHERE tenant_id=t AND job_id=j)
   OR EXISTS(SELECT 1 FROM app.customer_credit_note WHERE tenant_id=t AND job_id=j)
   OR EXISTS(SELECT 1 FROM app.customer_payment WHERE tenant_id=t AND job_id=j)
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 END IF;
 ts:=clock_timestamp();
 IF NOT EXISTS(SELECT 1 FROM app.quote_version WHERE tenant_id=t AND id=d.id) THEN
  INSERT INTO app.quote_version(id,tenant_id,job_id,version,content_hash,net_value_pence,status)
  VALUES(d.id,t,j,d.document_version,d.content_hash,(d.snapshot->>'netPence')::bigint,'accepted');
 END IF;
 INSERT INTO app.quote_acceptance(id,tenant_id,job_id,document_id,document_version,document_hash,accepted_total_pence,currency,acceptance_kind,actor_membership_id,stated_customer_name,stated_method,accepted_at,evidence_id)
 VALUES(aid,t,j,d.id,d.document_version,d.content_hash,(d.snapshot->>'totalPence')::bigint,'GBP','customer_authenticated',NULL,d.snapshot->'customer'->>'name','customer_portal',ts,NULL);
 INSERT INTO app.quote_acceptance_sequence(tenant_id,job_id,document_id,acceptance_id,acceptance_sequence,replaces_acceptance_id)
 VALUES(t,j,d.id,aid,coalesce(previous_seq,0)+1,previous_id);
 INSERT INTO app.acceptance_event(id,tenant_id,job_id,document_id,document_version,document_hash,acceptance_id,kind,actor_membership_id,occurred_at)
 VALUES(eid,t,j,d.id,d.document_version,d.content_hash,aid,'accepted',NULL,ts);
 UPDATE app.job SET status='accepted',revision=revision+1,accepted_quote_version_id=d.id,updated_at=ts WHERE tenant_id=t AND id=j;
 result:=jsonb_build_object('version','customer-quote-accepted.v1','acceptanceId',aid,'jobId',j,'target',target,'method','customer_authenticated');
 INSERT INTO app.customer_quote_approval(tenant_id,command_id,job_id,acceptance_id,session_id,customer_id,party_binding_id,command,result)
 VALUES(t,(cmd->>'commandId')::uuid,j,aid,s.id,c,g.party_binding_id,cmd,result);
 -- Customer session is the actor; only immutable identifiers/hash enter the sealed audit payload.
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'version','audit.v1','actorRef','customer-session:'||s.id::text,
  'eventType','quote.acceptance.customer_authenticated','subjectType','quote_document','subjectRef',d.id::text,
  'payload',jsonb_build_object('references',jsonb_build_object('acceptanceId',aid::text,'acceptanceEventId',eid::text),'hashes',jsonb_build_object('documentHash',d.content_hash),'classifications',jsonb_build_object('action','commercial')))),'checked_operation');
 PERFORM app.lp11_close_customer_scope();
 RETURN result;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
 RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
END $$;

  -- app.lp11_open_customer_scope: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.lp11_open_customer_scope(t uuid,j uuid,c uuid,d text,operation text,new_session uuid DEFAULT NULL) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE scope control_plane.lp11_customer_scope; g uuid; s uuid; sponsor uuid;
BEGIN
 IF t IS NULL OR j IS NULL OR c IS NULL OR d IS NULL OR d !~ '^[0-9a-f]{64}$'
  OR (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) OR operation IS NULL OR operation NOT IN('redeem','resolve','signout') THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 SELECT * INTO scope FROM control_plane.lp11_customer_scope x WHERE x.transaction_id=pg_current_xact_id_if_assigned();
 IF FOUND THEN
  IF (scope.tenant_id,scope.job_id,scope.customer_id,scope.lookup_digest,scope.lookup_kind)
     IS DISTINCT FROM (t,j,c,d,'authorized_session'::text) OR operation<>'resolve' THEN
   RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
  END IF;
  RETURN false;
 END IF;
 IF app.lp11_policy_tenant() IS NOT NULL AND t IS DISTINCT FROM app.lp11_policy_tenant() THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 INSERT INTO control_plane.lp11_customer_scope VALUES
  (pg_current_xact_id(),t,j,c,d,CASE WHEN operation='redeem' THEN 'redeem' ELSE 'session' END,NULL,NULL,NULL,NULL);
 IF operation='redeem' THEN
  SELECT rowdata.id,rowdata.issuer_membership_id INTO g,sponsor FROM app.customer_portal_grant rowdata
   WHERE (rowdata.tenant_id,rowdata.job_id,rowdata.customer_id,rowdata.token_digest)=(t,j,c,d)
    AND rowdata.revoked_at IS NULL AND rowdata.consumed_at IS NULL AND rowdata.expires_at>clock_timestamp();
  s:=new_session;
 ELSE
  SELECT rowdata.id,rowdata.grant_id INTO s,g FROM app.customer_portal_session rowdata
   WHERE (rowdata.tenant_id,rowdata.job_id,rowdata.customer_id,rowdata.token_digest)=(t,j,c,d)
    AND rowdata.revoked_at IS NULL AND rowdata.expires_at>clock_timestamp();
 END IF;
 IF g IS NULL OR s IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 UPDATE control_plane.lp11_customer_scope x SET
  grant_id=g,session_id=s,issuer_membership_id=sponsor,
  lookup_kind=CASE WHEN operation='redeem' THEN 'authorized_link' ELSE 'authorized_session' END
 WHERE x.transaction_id=pg_current_xact_id_if_assigned();
 RETURN true;
END $$;

  -- identity.extra_customer_use: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION identity.extra_customer_use(t uuid,j uuid,c uuid,digest text,session_digest text,operation text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE k app.extra_client_link; s app.extra_client_session; closed text; sid uuid:=gen_random_uuid(); opened boolean;
BEGIN
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) OR operation IS NULL OR operation NOT IN('redeem','resolve','signout') THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM set_config('app.tenant_id',t::text,true);
 -- Same order as approval/withdraw: shared tenant lock, then job lock, then audit.
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,417));
 opened:=app.lp11_open_extra_customer(t,j,c,digest,operation,NULL,sid,session_digest);
 IF opened IS NULL THEN RETURN NULL; END IF;
 IF operation='redeem' THEN
  SELECT l.* INTO k FROM app.extra_client_signin b JOIN app.extra_client_link l ON(l.tenant_id,l.id)=(b.tenant_id,b.link_id)
   WHERE b.tenant_id=t AND b.signin_digest=digest;
 ELSE
  SELECT * INTO s FROM app.extra_client_session WHERE tenant_id=t AND token_digest=digest;
  SELECT * INTO k FROM app.extra_client_link WHERE tenant_id=t AND id=s.link_id;
 END IF;
 -- No match delegates to the unchanged customer sign-in implementation.
 IF k.id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF k.job_id<>j OR k.approver_membership_id<>c THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF NOT app.lp6d_xc_link_current(k.id) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM app.lp6d_client_view_authority(j,k.request_id,c,k.recipient);
 IF NOT (app.lp6d_mon8_feature_decision(c,'approval_chains')->>'executable')::boolean THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT kind INTO closed FROM app.extra_client_link_closure WHERE tenant_id=t AND link_id=k.id;
 IF closed IN('revoked','replaced') THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF operation='redeem' THEN
  IF closed IS NOT NULL OR clock_timestamp()>=k.expires_at OR session_digest IS NULL OR session_digest !~ '^[a-f0-9]{64}$'
   OR EXISTS(SELECT 1 FROM app.extra_client_session WHERE tenant_id=t AND link_id=k.id) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  INSERT INTO app.extra_client_session(tenant_id,id,link_id,token_digest,expires_at) VALUES(t,sid,k.id,session_digest,clock_timestamp()+interval '1 hour');
  PERFORM app.append_final_check_audit(gen_random_uuid(),'membership:'||c::text,j,'contractor.extra.client_signed_in',jsonb_build_object('sessionId',sid,'linkId',k.id));
 ELSE
  IF s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  IF operation='signout' THEN
   UPDATE app.extra_client_session SET revoked_at=clock_timestamp() WHERE tenant_id=t AND id=s.id;
   PERFORM app.append_final_check_audit(gen_random_uuid(),'membership:'||c::text,j,'contractor.extra.client_signed_out',jsonb_build_object('sessionId',s.id));
  END IF;
 END IF;
 IF opened THEN PERFORM app.lp11_close_extra_customer(); END IF;
 RETURN jsonb_build_object('version','customer-session.v1','jobId',j,'customerId',c,'extraApprover',true);
END $$;

  -- app.lp11_open_extra_customer: main's latest body is packages/db/migrations/0765_lp11_bound_tenant_rls.sql. Only the database-name predicate differs.
CREATE OR REPLACE FUNCTION app.lp11_open_extra_customer(t uuid,j uuid,c uuid,d text,operation text,
 recipient text DEFAULT NULL, next_id uuid DEFAULT NULL,next_digest text DEFAULT NULL) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE x control_plane.lp11_extra_customer_scope; k app.extra_client_link; s app.extra_client_session;
 l uuid;
 kind text:=CASE WHEN operation='resolve' THEN 'session' ELSE operation END;
BEGIN
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) OR t IS NULL OR j IS NULL OR c IS NULL
  OR d IS NULL OR d !~ '^[0-9a-f]{64}$' OR kind IS NULL OR kind NOT IN('redeem','session','signout','link') THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 SELECT * INTO x FROM control_plane.lp11_extra_customer_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
 IF FOUND THEN
  IF (x.tenant_id,x.job_id,x.approver_id) IS DISTINCT FROM (t,j,c) OR x.issuer_id IS NULL THEN
   RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
  END IF;
  IF operation='resolve' THEN
   IF x.lookup_kind='session' AND x.lookup_digest=d THEN RETURN false; END IF;
   IF x.lookup_kind='link' AND EXISTS(SELECT FROM app.extra_client_session p
    WHERE (p.tenant_id,p.id,p.token_digest)=(t,x.session_id,d)) THEN RETURN false; END IF;
  ELSIF operation='link' AND EXISTS(SELECT FROM app.extra_client_link l
   WHERE (l.tenant_id,l.id,l.token_hash,lower(l.recipient))=(t,x.link_id,d,lower(lp11_open_extra_customer.recipient))) THEN
   RETURN false;
  END IF;
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 IF app.lp11_policy_tenant() IS NOT NULL AND app.lp11_policy_tenant() IS DISTINCT FROM t THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 INSERT INTO control_plane.lp11_extra_customer_scope(transaction_id,tenant_id,job_id,approver_id,lookup_kind,lookup_digest,recipient)
 VALUES(pg_current_xact_id(),t,j,c,kind,d,recipient);
 IF kind='redeem' THEN
  SELECT p.link_id INTO l FROM app.extra_client_signin p WHERE (p.tenant_id,p.signin_digest)=(t,d);
 ELSIF kind IN('session','signout') THEN
  SELECT * INTO s FROM app.extra_client_session p WHERE (p.tenant_id,p.token_digest)=(t,d);
  l:=s.link_id;
 ELSE
  SELECT p.id INTO l FROM app.extra_client_link p
   WHERE (p.tenant_id,p.job_id,p.approver_membership_id,p.token_hash,lower(p.recipient))=(t,j,c,d,lower(lp11_open_extra_customer.recipient));
 END IF;
 IF l IS NULL THEN
  DELETE FROM control_plane.lp11_extra_customer_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
  RETURN NULL;
 END IF;
 UPDATE control_plane.lp11_extra_customer_scope SET link_id=l WHERE transaction_id=pg_current_xact_id_if_assigned();
 SELECT * INTO k FROM app.extra_client_link p WHERE (p.tenant_id,p.id)=(t,l);
 IF (k.tenant_id,k.job_id,k.approver_membership_id) IS DISTINCT FROM (t,j,c) THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 IF kind='link' THEN SELECT * INTO s FROM app.extra_client_session p WHERE (p.tenant_id,p.link_id)=(t,l); END IF;
 IF kind<>'redeem' AND (s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at<=clock_timestamp()) THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM app.lp11_fill_extra_link_scope(k,coalesce(s.id,next_id),next_digest);
 RETURN true;
END $$;

  -- Round 2: the issuer objects belong to one least-privilege owner on every path. jobguard_v2_link_issuer
  -- can't log in; it bypasses RLS only to read the builder's own membership and firm link across tenants,
  -- and it is granted only what the recorder and the recheck read.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobguard_v2_link_issuer') THEN
    CREATE ROLE jobguard_v2_link_issuer NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
  GRANT USAGE ON SCHEMA app, control_plane TO jobguard_v2_link_issuer;
  GRANT SELECT ON app.job, app.membership, app.contractor_membership_revocation,
    control_plane.identity_practice_company, control_plane.identity_practice_credential TO jobguard_v2_link_issuer;
  GRANT EXECUTE ON FUNCTION app.linked_practice_authority(text) TO jobguard_v2_link_issuer;

  -- The issuing builder of each V2 grant. Written only by the grant trigger below; never updated or deleted.
  -- It holds no credential, only the builder's own owner membership in the builder's identity tenant.
  CREATE TABLE IF NOT EXISTS app.v2_customer_link_issuer (
    tenant_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    identity_tenant_id uuid NOT NULL,
    identity_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, grant_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES app.customer_portal_grant (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id),
    FOREIGN KEY (identity_tenant_id, identity_membership_id) REFERENCES app.membership (tenant_id, id)
  );
  ALTER TABLE app.v2_customer_link_issuer OWNER TO jobguard_v2_link_issuer;
  ALTER TABLE app.v2_customer_link_issuer ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_customer_link_issuer FORCE ROW LEVEL SECURITY;
  REVOKE ALL ON app.v2_customer_link_issuer FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_migration,
    jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  -- Firm lock, as on every V2 table. No application role is granted the table.
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.v2_customer_link_issuer'::regclass AND polname = 'v2_practice_firm') THEN
    CREATE POLICY v2_practice_firm ON app.v2_customer_link_issuer AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(v2_customer_link_issuer.tenant_id,v2_customer_link_issuer.job_id)));
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_customer_link_issuer_immutable() RETURNS trigger
   LANGUAGE plpgsql SET search_path=pg_catalog AS $immutable$
  BEGIN
   RAISE EXCEPTION 'V2_CUSTOMER_LINK_ISSUER_IMMUTABLE' USING ERRCODE='42501';
  END $immutable$;
  ALTER FUNCTION app.v2_customer_link_issuer_immutable() OWNER TO jobguard_v2_link_issuer;
  REVOKE ALL ON FUNCTION app.v2_customer_link_issuer_immutable() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_customer_link_issuer_immutable BEFORE UPDATE OR DELETE ON app.v2_customer_link_issuer
    FOR EACH ROW EXECUTE FUNCTION app.v2_customer_link_issuer_immutable();

  -- Every V2 grant records its issuer in the same transaction, from the builder's own linked credential, which the
  -- issuing request names in app.v2_link_issuer_credential. The credential is verified here (live, unrevoked, and
  -- this job's firm), and the setting is cleared before anything else, so it covers one grant only.
  CREATE OR REPLACE FUNCTION app.v2_customer_link_issuer_record() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $record$
  DECLARE presented text := nullif(current_setting('app.v2_link_issuer_credential', true), '');
   c control_plane.identity_practice_credential; firm text;
  BEGIN
   PERFORM set_config('app.v2_link_issuer_credential', '', true);
   IF presented IS NULL OR presented !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   SELECT * INTO c FROM control_plane.identity_practice_credential WHERE token_digest = presented;
   IF NOT FOUND THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   BEGIN
    SELECT a.owner_digest INTO firm FROM app.linked_practice_authority(presented) a;
   EXCEPTION WHEN invalid_authorization_specification THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
   END;
   IF firm IS DISTINCT FROM c.owner_digest::text OR NOT EXISTS (SELECT FROM app.job j
     WHERE (j.tenant_id, j.id) = (NEW.tenant_id, NEW.job_id) AND j.practice_session_digest::text = firm)
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   INSERT INTO app.v2_customer_link_issuer (tenant_id, grant_id, job_id, identity_tenant_id, identity_membership_id)
   VALUES (NEW.tenant_id, NEW.id, NEW.job_id, c.identity_tenant_id, c.membership_id);
   RETURN NULL;
  END $record$;
  ALTER FUNCTION app.v2_customer_link_issuer_record() OWNER TO jobguard_v2_link_issuer;
  REVOKE ALL ON FUNCTION app.v2_customer_link_issuer_record() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_customer_link_issuer_record AFTER INSERT ON app.customer_portal_grant
    FOR EACH ROW EXECUTE FUNCTION app.v2_customer_link_issuer_record();

  -- The recheck: the issuing builder is still an owner (not revoked, not expired, not a revoked contractor) and the
  -- builder's firm is still this job's firm. One read and no row locks, like the rest of main's grant check, so it
  -- never waits after the caller has read its clock and never changes main's lock order.
  CREATE OR REPLACE FUNCTION app.v2_customer_link_issuer_current(g app.customer_portal_grant) RETURNS boolean
   LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $current$
   SELECT EXISTS (SELECT FROM app.v2_customer_link_issuer i
    JOIN app.membership m ON (m.tenant_id, m.id) = (i.identity_tenant_id, i.identity_membership_id)
    JOIN app.job own_job ON (own_job.tenant_id, own_job.id) = (i.tenant_id, i.job_id)
    JOIN control_plane.identity_practice_company f ON f.identity_tenant_id = m.tenant_id
     AND f.owner_digest::text = own_job.practice_session_digest::text
    WHERE (i.tenant_id, i.grant_id, i.job_id) = (g.tenant_id, g.id, g.job_id)
     AND m.role = 'owner' AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > clock_timestamp())
     AND NOT EXISTS (SELECT FROM app.contractor_membership_revocation r WHERE (r.tenant_id, r.membership_id) = (m.tenant_id, m.id)))
  $current$;
  ALTER FUNCTION app.v2_customer_link_issuer_current(app.customer_portal_grant) OWNER TO jobguard_v2_link_issuer;
  REVOKE ALL ON FUNCTION app.v2_customer_link_issuer_current(app.customer_portal_grant) FROM PUBLIC;
  -- customer_portal_current runs inside main's definers, all owned by jobguard_migration.
  GRANT EXECUTE ON FUNCTION app.v2_customer_link_issuer_current(app.customer_portal_grant) TO jobguard_migration;

  -- Round 2 (desktop review P2 #4): the builder can withdraw a misdirected link at once. Main's revoke needs a
  -- real-tenant issuer, which a linked V2 builder isn't. This revokes every live grant on the firm's own job (the
  -- same request-bound check as main's issue), cancels any unsent sign-in message, and audits each revocation.
  -- A revoked grant fails main's grant check, so an unused link and a signed-in customer session both stop.
  CREATE OR REPLACE FUNCTION app.v2_customer_link_revoke(t uuid, j uuid, session_digest text) RETURNS integer
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $revoke$
  DECLARE g record; n integer := 0; ts timestamptz;
  BEGIN
   IF current_database() <> 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   PERFORM app.current_actor();
   IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
    OR t IS DISTINCT FROM app.current_tenant()
    OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,t)) IS DISTINCT FROM app.current_actor() THEN
    RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
   END IF;
   PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
   IF NOT EXISTS (SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest)
   THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   ts := clock_timestamp();
   FOR g IN SELECT id, outbox_id FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND revoked_at IS NULL ORDER BY id FOR UPDATE LOOP
    UPDATE app.customer_portal_grant SET revoked_at=ts WHERE tenant_id=t AND id=g.id;
    UPDATE app.action_outbox SET status='cancelled',updated_at=ts WHERE tenant_id=t AND id=g.outbox_id AND status IN('pending','retryable');
    PERFORM app.customer_portal_audit(t,g.id,'revoked');
    n := n + 1;
   END LOOP;
   RETURN n;
  END $revoke$;
  ALTER FUNCTION app.v2_customer_link_revoke(uuid,uuid,text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_customer_link_revoke(uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_customer_link_revoke(uuid,uuid,text) TO jobguard_runtime;

  -- app.customer_portal_current: main's latest body is packages/db/migrations/0733_real_customer_link_own_quote.sql, with one conjunct appended: the issuing builder's recheck.
CREATE OR REPLACE FUNCTION app.customer_portal_current(g app.customer_portal_grant) RETURNS boolean
 LANGUAGE sql VOLATILE SET search_path=pg_catalog AS $$
 SELECT g.revoked_at IS NULL AND EXISTS(SELECT 1 FROM app.membership m WHERE m.tenant_id=g.tenant_id AND m.id=g.issuer_membership_id AND m.account_id=g.company_id AND m.role IN('owner','finance') AND m.revoked_at IS NULL AND(m.expires_at IS NULL OR m.expires_at>clock_timestamp()) AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE r.tenant_id=m.tenant_id AND r.membership_id=m.id)) AND EXISTS(
  SELECT 1 FROM app.job_party_current c JOIN app.job_party_binding b ON(b.tenant_id,b.job_id,b.id)=(c.tenant_id,c.job_id,c.binding_id)
  JOIN app.job j ON(j.tenant_id,j.id)=(b.tenant_id,b.job_id)
  LEFT JOIN app.job_commercial_track track ON(track.tenant_id,track.job_id)=(b.tenant_id,b.job_id)
  WHERE c.tenant_id=g.tenant_id AND c.job_id=g.job_id AND c.binding_id=g.party_binding_id
   AND b.customer_id=g.customer_id AND b.customer_revision_id=g.customer_revision_id
   AND ((track.job_track='small_builder' AND track.environment='synthetic_demo') OR (track.job_id IS NULL AND j.provenance='system_generated_quote' AND j.status IN('draft','quoting','accepted')))
   AND NOT EXISTS(SELECT 1 FROM app.contractor_party_binding cp WHERE cp.tenant_id=g.tenant_id AND cp.job_id=g.job_id)
   AND NOT EXISTS(SELECT 1 FROM app.customer_revision r WHERE r.tenant_id=g.tenant_id AND r.customer_id=g.customer_id AND r.revision>(SELECT revision FROM app.customer_revision WHERE tenant_id=g.tenant_id AND id=g.customer_revision_id)))
 AND (g.quote_document_id IS NULL OR EXISTS(
  SELECT 1 FROM app.quote_document_version doc
  JOIN app.quote_draft draft ON(draft.tenant_id,draft.job_id,draft.current_revision_id)=(doc.tenant_id,doc.job_id,doc.quote_revision_id)
  WHERE doc.tenant_id=g.tenant_id AND doc.job_id=g.job_id AND doc.id=g.quote_document_id
   AND EXISTS(SELECT 1 FROM app.job own_job JOIN control_plane.practice_session session ON session.token_digest=own_job.practice_session_digest
    WHERE own_job.tenant_id=g.tenant_id AND own_job.id=g.job_id AND session.revoked_at IS NULL AND session.expires_at>clock_timestamp())
   AND doc.snapshot->'jobParties'->>'bindingId'=g.party_binding_id::text
   AND doc.snapshot->'jobParties'->>'customerRevisionId'=g.customer_revision_id::text
   AND EXISTS(SELECT 1 FROM app.quote_send s WHERE s.tenant_id=g.tenant_id AND s.job_id=g.job_id AND s.document_id=doc.id AND s.content_hash=doc.content_hash)
   AND NOT EXISTS(SELECT 1 FROM app.quote_document_version newer WHERE newer.tenant_id=g.tenant_id AND newer.job_id=g.job_id AND newer.document_version>doc.document_version)
   AND NOT EXISTS(SELECT 1 FROM app.acceptance_event e WHERE e.tenant_id=g.tenant_id AND e.job_id=g.job_id AND e.document_id=doc.id AND e.kind='superseded')))
 AND app.v2_customer_link_issuer_current(g)
$$;
END
$v2$;
COMMIT;
