-- v2-after: 2103_v2_customer_link, 2262_v2_customer_signout, 2273_v2_deployment
-- CW-47 quote send (pilot only). Ben, 18 Dec 2026: from the 3 Jan pilot a builder may send a quote link to their real
-- customer, only on the builder's own tap (card cmsg_017sAKPbdvcrmzH55hP5zkSL7S1GWS1wAUT3Q9A8TGGTeE), through Brevo on
-- the free plan (card cmsg_017sAKPbdvcrmzH55hP5zkSL278SKVXbvpKTVi5knSMA7f).
-- 1. app.v2_pilot_issue_customer_link: 2103's practice issuer (own quote path) with six changes, and nothing else:
--    pilot database only (app.v2_is_pilot()); a real address (never .invalid); a live link already sent for this exact
--    quote version refuses CUSTOMER_LINK_ALREADY_SENT (one tap, one email); the outbox row names the one real adapter
--    brevo_customer_link under policy customer-link.pilot.v1; the link lasts 30 days (withdrawn or superseded sooner,
--    by customer_portal_current as before); it returns the outbox action to deliver. Everything else (binding, owner recheck, quote_send, issuer record, audit)
--    is the practice issuer's own. The rehearsal issuer is not changed.
-- 2. app.action_outbox may hold that one real adapter name, and only on the pilot database under its own policy
--    (a trigger), so rehearsal and practice sends stay fake and caught locally.
-- 3. app.v2_pilot_quote_link_state: the Send screen's read of its own job's newest pilot link (with its grant id), and
--    app.v2_pilot_withdraw_customer_link: the builder withdraws that ONE link by its id (planner 21 Dec), not every live
--    link on the job like 2103's app.v2_customer_link_revoke (unchanged here), so a retried withdraw answers
--    'already_ended' and can't cancel a newer link.
-- 4. A grant may last 30 days only as the pilot's emailed link (constraint + trigger); main's stay 10 minutes.
-- 5. identity.customer_portal_use: that emailed link opens again while it lasts (2262's body, one condition).
-- 6. app.lp11_open_customer_scope: the same one condition (2103's body).
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regprocedure('app.demo_issue_customer_link(uuid,uuid,uuid,text,text,text)') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_pilot_issue_customer_link(t uuid, j uuid, c uuid, session_digest text, link_digest text, content text) RETURNS uuid
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $issue$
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
 -- CW-47: the V2 pilot database only (2273's marker), the shared V2 firm tenant only.
 IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
 own_quote:=NOT EXISTS(SELECT 1 FROM app.final_account_lock WHERE tenant_id=t AND job_id=j);
 -- CW-47: the builder's own quote before the final account only. The post-lock practice issuer is not offered in pilot.
 IF NOT own_quote THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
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
 IF b.id IS NULL OR recipient IS NULL OR recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' OR recipient ~ '\.invalid$' OR link_digest IS NULL OR link_digest !~ '^[a-f0-9]{64}$'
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
 -- CW-47 one tap, one email: a live link for this exact quote version was already sent, so nothing is sent again.
 IF EXISTS(SELECT 1 FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND quote_document_id=document_id
   AND revoked_at IS NULL AND expires_at>ts) THEN RAISE EXCEPTION 'CUSTOMER_LINK_ALREADY_SENT' USING ERRCODE='P0001'; END IF;
 IF EXISTS(SELECT 1 FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND issued_at>ts-interval '1 minute') THEN RAISE EXCEPTION 'CUSTOMER_LINK_RATE_LIMITED' USING ERRCODE='P0001'; END IF;
 UPDATE app.action_outbox SET status='cancelled',updated_at=ts WHERE tenant_id=t AND id IN(SELECT outbox_id FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j) AND status IN('pending','retryable');
 UPDATE app.customer_portal_grant SET revoked_at=ts WHERE tenant_id=t AND job_id=j AND revoked_at IS NULL;
 hash:=encode(sha256(convert_to(content,'UTF8')),'hex');
 INSERT INTO app.decision(id,tenant_id,subject_type,subject_ref,action_type) VALUES(d,t,'customer_portal',g::text,'customer_portal.signin.send');
 INSERT INTO app.decision_resolution(id,tenant_id,decision_id,resolution,actor_membership_id) VALUES(r,t,d,'approved',m.id);
 INSERT INTO app.action_authorization(id,tenant_id,decision_id,resolution_id,actor_membership_id,action_type,recipient,content_hash,aggregate_revision,policy_version,expires_at)
 VALUES(a,t,d,r,m.id,'customer_portal.signin.send',recipient,hash,b.revision,'customer-link.pilot.v1',ts+interval '30 days');
 INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,recipient,content_hash,immutable_content,aggregate_revision,policy_version,authorization_expires_at)
 VALUES(o,t,a,'brevo_customer_link','customer-signin:'||g::text,'customer_portal.signin.send',recipient,hash,content,b.revision,'customer-link.pilot.v1',ts+interval '30 days');
 INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,issuer_membership_id,outbox_id,issued_at,expires_at,quote_document_id,quote_document_version,quote_document_hash)
 VALUES(t,g,m.account_id,j,c,b.id,b.customer_revision_id,link_digest,m.id,o,ts,ts+interval '30 days',document_id,doc.document_version,doc.content_hash);
 IF NOT app.customer_portal_current((SELECT x FROM app.customer_portal_grant x WHERE tenant_id=t AND id=g)) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM app.customer_portal_audit(t,g,'issued');
 -- CW-47: the caller delivers this one outbox action straight away (runtime cannot read the grant table).
 RETURN o;
END;
END
$issue$;
  REVOKE ALL ON FUNCTION app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text) TO jobguard_runtime;

  -- 3. The builder's Send screen reads its own job's newest pilot link (runtime cannot read the grant table itself).
  CREATE OR REPLACE FUNCTION app.v2_pilot_quote_link_state(t uuid, j uuid, session_digest text) RETURNS jsonb
   LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $state$
  DECLARE r jsonb;
  BEGIN
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot()
   THEN RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
   IF app.current_actor() IS NULL OR t IS DISTINCT FROM app.current_tenant()
    OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,t)) IS DISTINCT FROM app.current_actor()
    OR NOT EXISTS (SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest) THEN
    RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
   END IF;
   SELECT jsonb_build_object('linkId',g.id,'documentId',g.quote_document_id,'reference',d.reference,'documentVersion',d.document_version,
     'issuedAt',g.issued_at,'expiresAt',g.expires_at,'revoked',g.revoked_at IS NOT NULL,'status',o.status) INTO r
     FROM app.customer_portal_grant g
     JOIN app.quote_document_version d ON (d.tenant_id,d.job_id,d.id)=(g.tenant_id,g.job_id,g.quote_document_id)
     JOIN app.action_outbox o ON (o.tenant_id,o.id)=(g.tenant_id,g.outbox_id)
    WHERE g.tenant_id=t AND g.job_id=j AND o.adapter='brevo_customer_link'
    ORDER BY g.issued_at DESC LIMIT 1;
   RETURN r;
  END $state$;
  REVOKE ALL ON FUNCTION app.v2_pilot_quote_link_state(uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_quote_link_state(uuid,uuid,text) TO jobguard_runtime;

  -- 3b. The builder withdraws ONE link: the one their Send screen showed (its grant id), never "every live link on the job"
  --     (2103's app.v2_customer_link_revoke). A withdraw retried after a lost answer therefore cannot cancel a newer link:
  --     on a link that has already ended (withdrawn, superseded, expired) it answers 'already_ended' and changes nothing.
  CREATE OR REPLACE FUNCTION app.v2_pilot_withdraw_customer_link(t uuid, j uuid, session_digest text, link uuid) RETURNS text
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $withdraw$
  DECLARE g record; ts timestamptz;
  BEGIN
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot()
   THEN RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
   IF app.current_actor() IS NULL OR t IS DISTINCT FROM app.current_tenant()
    OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,t)) IS DISTINCT FROM app.current_actor() THEN
    RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
   END IF;
   PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
   IF NOT EXISTS (SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest)
   THEN RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501'; END IF;
   SELECT c.id, c.outbox_id, c.revoked_at, c.expires_at INTO g
     FROM app.customer_portal_grant c JOIN app.action_outbox o ON (o.tenant_id,o.id)=(c.tenant_id,c.outbox_id)
    WHERE c.tenant_id=t AND c.job_id=j AND c.id=link AND o.adapter='brevo_customer_link' FOR UPDATE OF c;
   IF g.id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_LINK_NOT_FOUND' USING ERRCODE='P0002'; END IF;
   ts := clock_timestamp();
   IF g.revoked_at IS NOT NULL OR g.expires_at<=ts THEN RETURN 'already_ended'; END IF;
   UPDATE app.customer_portal_grant SET revoked_at=ts WHERE tenant_id=t AND id=g.id;
   UPDATE app.action_outbox SET status='cancelled',updated_at=ts WHERE tenant_id=t AND id=g.outbox_id AND status IN('pending','retryable');
   PERFORM app.customer_portal_audit(t,g.id,'revoked');
   RETURN 'withdrawn';
  END $withdraw$;
  REVOKE ALL ON FUNCTION app.v2_pilot_withdraw_customer_link(uuid,uuid,text,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_withdraw_customer_link(uuid,uuid,text,uuid) TO jobguard_runtime;

  ALTER TABLE app.action_outbox DROP CONSTRAINT IF EXISTS action_outbox_adapter_check;
  ALTER TABLE app.action_outbox ADD CONSTRAINT action_outbox_adapter_check
    CHECK (adapter LIKE 'fake_%' OR adapter = 'brevo_customer_link');

  -- 4. A pilot quote link lives up to 30 days (main's links: exactly 10 minutes, one use). Only a grant whose outbox action
  --    is the pilot's Brevo link may carry the 30 days, and only on the pilot database.
  --    The trigger below admits a 30-day grant only when its outbox action is that Brevo link (checked at insert, in
  --    the issuer's tenant scope), so afterwards the 30-day life itself marks an emailed pilot link.
  CREATE OR REPLACE FUNCTION app.v2_pilot_emailed_grant(g app.customer_portal_grant) RETURNS boolean
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $emailed$
   SELECT app.v2_is_pilot() AND g.expires_at = g.issued_at + interval '30 days'
  $emailed$;
  REVOKE ALL ON FUNCTION app.v2_pilot_emailed_grant(app.customer_portal_grant) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_emailed_grant(app.customer_portal_grant) TO jobguard_session_lookup;

  ALTER TABLE app.customer_portal_grant DROP CONSTRAINT IF EXISTS customer_portal_grant_check;
  ALTER TABLE app.customer_portal_grant ADD CONSTRAINT customer_portal_grant_check
    CHECK (expires_at = issued_at + interval '10 minutes' OR expires_at = issued_at + interval '30 days');
  CREATE OR REPLACE FUNCTION app.v2_pilot_grant_life_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $life$
  BEGIN
   IF NEW.expires_at <> NEW.issued_at + interval '10 minutes' AND NOT (app.v2_pilot_emailed_grant(NEW)
     AND EXISTS (SELECT 1 FROM app.action_outbox o WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.outbox_id
      AND o.adapter='brevo_customer_link' AND o.policy_version='customer-link.pilot.v1')) THEN
    RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END $life$;
  REVOKE ALL ON FUNCTION app.v2_pilot_grant_life_guard() FROM PUBLIC;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='app.customer_portal_grant'::regclass AND tgname='v2_pilot_grant_life_guard') THEN
    CREATE TRIGGER v2_pilot_grant_life_guard BEFORE INSERT OR UPDATE OF issued_at, expires_at, outbox_id
      ON app.customer_portal_grant FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_grant_life_guard();
  END IF;

  --    A link had at most one customer session (a unique key). An emailed pilot link opens again, one session per
  --    opening, so the key becomes a trigger that keeps "one session per link" for every other link.
  ALTER TABLE app.customer_portal_session DROP CONSTRAINT IF EXISTS customer_portal_session_tenant_id_grant_id_key;
  CREATE OR REPLACE FUNCTION app.v2_pilot_one_session_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $one$
  DECLARE g app.customer_portal_grant;
  BEGIN
   SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=NEW.tenant_id AND id=NEW.grant_id;
   IF EXISTS (SELECT 1 FROM app.customer_portal_session s WHERE s.tenant_id=NEW.tenant_id AND s.grant_id=NEW.grant_id AND s.id<>NEW.id)
     AND NOT (g.id IS NOT NULL AND app.v2_pilot_emailed_grant(g)) THEN
    RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='23505';
   END IF;
   RETURN NEW;
  END $one$;
  REVOKE ALL ON FUNCTION app.v2_pilot_one_session_guard() FROM PUBLIC;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='app.customer_portal_session'::regclass AND tgname='v2_pilot_one_session_guard') THEN
    CREATE TRIGGER v2_pilot_one_session_guard BEFORE INSERT OR UPDATE OF grant_id
      ON app.customer_portal_session FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_one_session_guard();
  END IF;

  -- 5. identity.customer_portal_use: 2262's body (2103 plus CL-04 sign-out) with one change (marked CW-47): a pilot emailed link may be opened again
  --    while it lasts, so the customer can come back to the quote from their email. Every other link stays one use.
CREATE OR REPLACE FUNCTION identity.customer_portal_use(t uuid,j uuid,c uuid,digest text,session_digest text,operation text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $use$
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
 -- CL-04 (V2 only): signing out needs only the customer's own live session, never a current link, so a kept cookie
 -- can't work again when the link's issuer, quote or practice session comes back.
 IF operation='signout' AND s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>ts THEN
  UPDATE app.customer_portal_session SET revoked_at=ts WHERE tenant_id=t AND id=s.id;
  PERFORM app.customer_portal_audit(t,s.id,'signed_out');
  IF opened THEN PERFORM app.lp11_close_customer_scope(); END IF;
  RETURN jsonb_build_object('version','customer-session.v1','jobId',j,'customerId',c,'companyId',g.company_id);
 END IF;
 IF g.id IS NULL OR NOT app.customer_portal_current(g) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF operation='redeem' THEN
  -- CW-47: a pilot quote link from the builder's email opens again until it ends (30 days, withdrawn or superseded);
  -- every other link stays one use.
  IF (g.consumed_at IS NOT NULL AND NOT app.v2_pilot_emailed_grant(g)) OR g.expires_at<=ts OR session_digest IS NULL OR session_digest !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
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
END $use$;

  -- 6. app.lp11_open_customer_scope: 2103's body with the same one change (its link lookup also required one use).
  --    Replaced as the bootstrap role, as 2103 did, so it keeps its owner (jobguard_session_lookup).
  RESET ROLE;
CREATE OR REPLACE FUNCTION app.lp11_open_customer_scope(t uuid,j uuid,c uuid,d text,operation text,new_session uuid DEFAULT NULL) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $scope$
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
    -- CW-47: an emailed pilot link may be opened again while it lasts; every other link stays one use.
    AND rowdata.revoked_at IS NULL AND (rowdata.consumed_at IS NULL OR app.v2_pilot_emailed_grant(rowdata)) AND rowdata.expires_at>clock_timestamp();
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
END $scope$;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_pilot_real_adapter_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $guard$
  BEGIN
   IF NEW.adapter NOT LIKE 'fake_%' AND (NOT app.v2_is_pilot() OR NEW.adapter <> 'brevo_customer_link'
     OR NEW.policy_version <> 'customer-link.pilot.v1' OR NEW.action_type <> 'customer_portal.signin.send'
     OR NEW.recipient IS NULL OR NEW.recipient ~ '\.invalid$') THEN
    RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END $guard$;
  REVOKE ALL ON FUNCTION app.v2_pilot_real_adapter_guard() FROM PUBLIC;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='app.action_outbox'::regclass AND tgname='v2_pilot_real_adapter_guard') THEN
    CREATE TRIGGER v2_pilot_real_adapter_guard BEFORE INSERT OR UPDATE OF adapter, policy_version, recipient, action_type
      ON app.action_outbox FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_real_adapter_guard();
  END IF;

  -- 7. CW-31: what the customer's pilot quote page shows besides the quote: the job's title and when this customer
  --    accepted. The same checks as identity.customer_portal_quote's read (live session for this job and customer,
  --    through 2103's scope), pilot only, read only. Owner jobguard_migration and EXECUTE for jobguard_identity, as
  --    customer_portal_quote.
  CREATE OR REPLACE FUNCTION identity.v2_pilot_customer_quote_facts(t uuid,j uuid,c uuid,digest text) RETURNS jsonb
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $facts$
  DECLARE job app.job; accepted timestamptz;
  BEGIN
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN
    RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
   END IF;
   PERFORM set_config('app.tenant_id',t::text,true);
   PERFORM app.lp11_open_customer_scope(t,j,c,digest,'resolve');
   PERFORM identity.customer_portal_use(t,j,c,digest,NULL,'resolve');
   SELECT * INTO job FROM app.job WHERE tenant_id=t AND id=j;
   IF job.accepted_quote_version_id IS NOT NULL THEN
    SELECT max(e.occurred_at) INTO accepted FROM app.acceptance_event e
     WHERE e.tenant_id=t AND e.job_id=j AND e.document_id=job.accepted_quote_version_id AND e.kind='accepted';
   END IF;
   PERFORM app.lp11_close_customer_scope();
   RETURN jsonb_build_object('jobTitle',job.title,'acceptedAt',accepted);
  END $facts$;
  REVOKE ALL ON FUNCTION identity.v2_pilot_customer_quote_facts(uuid,uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION identity.v2_pilot_customer_quote_facts(uuid,uuid,uuid,text) TO jobguard_identity;
  RESET ROLE;
END $v2$;

COMMIT;
