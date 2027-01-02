-- v2-after: 2142_v2_friday_update, 2348_v2_pilot_customer_quote_link
-- CW-47 Friday update send (pilot only). Ben, 18 Dec 2026: from the 3 Jan pilot a builder may send the Friday update to
-- their real customer, only on the builder's own tap (card cmsg_017sAKPbdvcrmzH55hP5zkSL7S1GWS1wAUT3Q9A8TGGTeE), through
-- the same Brevo free-plan sender as the quote link (2348). Design: /mnt/project-files/jobguard-v2/cw47/friday-send-design.md.
-- 1. 2142's recipient rule: the catcher address as before, or, on the pilot database only, the job's current saved
--    customer email (a real address), checked by a trigger at insert. Rehearsal and practice keep the catcher only.
-- 2. app.v2_pilot_friday_link binds ONE emailed link (2348's Brevo adapter and policy) to ONE sent Friday update row.
-- 3. app.v2_pilot_issue_friday_link: the builder's own job, a Friday update already sent to this customer's saved email,
--    one live link per sent update (FRIDAY_LINK_ALREADY_SENT), 30 days; a live link for an older update on the job ends.
--    Outside review BA13 (29 Dec 2026): the address the builder confirmed is compared under the binding lock before
--    anything is written. Each link send has its own send id (the first send's is the update's own command id), unique
--    per firm; requests carrying one id wait for each other, and the id is looked up only after the caller, firm and job
--    checks, among the firm's own sends. So the original request replayed after a withdrawal sends nothing
--    (FRIDAY_LINK_ALREADY_SENT), and the same id for another update or address is refused (COMMAND_CONFLICT). An update
--    whose link ended gets a new one only by a send with a new id naming that ended link (FRIDAY_LINK_ENDED otherwise),
--    at most once per ended link.
-- 4. app.v2_pilot_friday_link_state: the builder's read of the newest link. Withdrawing names ONE link with 2348's
--    app.v2_pilot_withdraw_customer_link (unchanged).
-- 5. identity.v2_pilot_customer_friday: the customer's read of the ONE update their link was sent for. Read only.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.v2_friday_update') IS NULL
    OR to_regprocedure('app.v2_pilot_withdraw_customer_link(uuid,uuid,text,uuid)') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  -- 1. The recipient rule.
  ALTER TABLE app.v2_friday_update DROP CONSTRAINT IF EXISTS v2_friday_update_recipient_check;
  ALTER TABLE app.v2_friday_update ADD CONSTRAINT v2_friday_update_recipient_check CHECK (
    recipient='customer@jobguard-v2.invalid'
    OR (recipient ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' AND recipient !~ '\.invalid$' AND recipient=lower(recipient)));
  CREATE OR REPLACE FUNCTION app.v2_pilot_friday_recipient_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $guard$
  DECLARE saved text;
  BEGIN
   IF NEW.recipient='customer@jobguard-v2.invalid' THEN RETURN NEW; END IF;
   SELECT lower(btrim(r.payload->>'email')) INTO saved FROM app.job_party_current c
     JOIN app.job_party_binding b ON (b.tenant_id,b.job_id,b.id)=(c.tenant_id,c.job_id,c.binding_id)
     JOIN app.customer_revision r ON (r.tenant_id,r.id)=(b.tenant_id,b.customer_revision_id)
    WHERE c.tenant_id=NEW.tenant_id AND c.job_id=NEW.job_id;
   IF current_database()<>'jobguard_v2_local' OR NOT app.v2_is_pilot() OR saved IS NULL OR saved IS DISTINCT FROM NEW.recipient THEN
    RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END $guard$;
  REVOKE ALL ON FUNCTION app.v2_pilot_friday_recipient_guard() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_pilot_friday_recipient_guard BEFORE INSERT OR UPDATE OF recipient, job_id ON app.v2_friday_update
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_friday_recipient_guard();
  -- The definers below read the update rows (as 2303's resolver reads its table): select only.
  DROP POLICY IF EXISTS v2_friday_update_definer ON app.v2_friday_update;
  CREATE POLICY v2_friday_update_definer ON app.v2_friday_update FOR SELECT TO jobguard_migration USING (true);

  -- 2. The binding. Insert-only; nobody but the definers below reads or writes it.
  CREATE TABLE IF NOT EXISTS app.v2_pilot_friday_link (
    tenant_id uuid NOT NULL, grant_id uuid NOT NULL, job_id uuid NOT NULL, command_id uuid NOT NULL, week date NOT NULL,
    content_hash char(64) NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
    -- Outside review BA13-2: the send behind this link (one link per send id, per firm: firm_digest is the builder's
    -- practice session digest, which the job carries), and the ended link a "Send a new link" replaces.
    send_id uuid NOT NULL, replaces_grant_id uuid, firm_digest text NOT NULL,
    CONSTRAINT v2_pilot_friday_link_firm_send UNIQUE (tenant_id, firm_digest, send_id), UNIQUE (tenant_id, replaces_grant_id),
    CHECK (replaces_grant_id IS DISTINCT FROM grant_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, grant_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES app.customer_portal_grant (tenant_id, id),
    FOREIGN KEY (tenant_id, command_id) REFERENCES app.v2_friday_update (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_pilot_friday_link_job ON app.v2_pilot_friday_link (tenant_id, job_id, command_id);
  REVOKE ALL ON TABLE app.v2_pilot_friday_link FROM PUBLIC;
  ALTER TABLE app.v2_pilot_friday_link ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_friday_link FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_pilot_friday_link_definer ON app.v2_pilot_friday_link;
  CREATE POLICY v2_pilot_friday_link_definer ON app.v2_pilot_friday_link TO jobguard_migration USING (true) WITH CHECK (true);
  CREATE OR REPLACE FUNCTION app.v2_pilot_friday_link_immutable() RETURNS trigger
   LANGUAGE plpgsql SET search_path=pg_catalog AS $immutable$
  BEGIN RAISE EXCEPTION 'PILOT_FRIDAY_LINK_IMMUTABLE' USING ERRCODE='42501'; END $immutable$;
  REVOKE ALL ON FUNCTION app.v2_pilot_friday_link_immutable() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_pilot_friday_link_immutable BEFORE UPDATE OR DELETE ON app.v2_pilot_friday_link
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_friday_link_immutable();

  -- 3. The issuer: 2365's request binding and owner checks, for a Friday update already sent to this customer.
  DROP FUNCTION IF EXISTS app.v2_pilot_issue_friday_link(uuid,uuid,uuid,text,text,text,uuid);
  CREATE OR REPLACE FUNCTION app.v2_pilot_issue_friday_link(t uuid, j uuid, c uuid, session_digest text, link_digest text, content text,
    command uuid, expected_recipient text, send uuid, replaces uuid) RETURNS uuid
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $issue$
BEGIN
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR t IS DISTINCT FROM app.current_tenant()
  OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,app.current_tenant())) IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE actor record; m app.membership; b app.job_party_binding; recipient text; u app.v2_friday_update;
 g uuid:=gen_random_uuid(); o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); res uuid:=gen_random_uuid(); a uuid:=gen_random_uuid();
 ts timestamptz; hash text; earlier record; newest uuid;
BEGIN
 IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
 IF command IS NULL OR send IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT membership_id AS member_id,identity_user_id AS user_id INTO actor FROM app.authenticate_practice_session(session_digest,t);
 IF actor.member_id IS NULL OR app.current_tenant() IS DISTINCT FROM t OR app.current_actor() IS DISTINCT FROM actor.member_id
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
 SELECT * INTO m FROM app.membership WHERE tenant_id=t AND id=actor.member_id AND role='owner' AND revoked_at IS NULL AND(expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE;
 IF m.id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
 PERFORM 1 FROM control_plane.practice_session WHERE token_digest=session_digest FOR SHARE;
 IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(session_digest,t) s
   WHERE s.membership_id=m.id AND s.identity_user_id=m.identity_user_id)
  OR app.current_actor() IS DISTINCT FROM m.id OR app.current_tenant() IS DISTINCT FROM t
  OR NOT EXISTS(SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest AND provenance='system_generated_quote')
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- The job's saved customer, a real address.
 SELECT bnd.* INTO b FROM app.job_party_current pc JOIN app.job_party_binding bnd ON(bnd.tenant_id,bnd.job_id,bnd.id)=(pc.tenant_id,pc.job_id,pc.binding_id)
 WHERE pc.tenant_id=t AND pc.job_id=j AND bnd.customer_id=c FOR SHARE OF pc;
 SELECT lower(btrim(payload->>'email')) INTO recipient FROM app.customer_revision WHERE tenant_id=t AND id=b.customer_revision_id;
 IF b.id IS NULL OR recipient IS NULL OR recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' OR recipient ~ '\.invalid$'
  OR link_digest IS NULL OR link_digest !~ '^[a-f0-9]{64}$' OR content IS NULL OR length(content)>4096
  OR content !~ ('^customer-friday-signin-reference\.v1:'||t::text||'/'||j::text||'/'||c::text||'/'||command::text||'/[A-Za-z0-9_-]{43}$')
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- Outside review BA13-1: the address read under the binding lock must be the one the builder confirmed, before any write.
 IF expected_recipient IS NULL OR lower(btrim(expected_recipient)) IS DISTINCT FROM recipient THEN
  RAISE EXCEPTION 'FRIDAY_CHANGED' USING ERRCODE='P0001'; END IF;
 -- The update: already sent (the builder's own Send tap), on this job, to this saved address.
 SELECT * INTO u FROM app.v2_friday_update WHERE tenant_id=t AND job_id=j AND command_id=command AND action='send';
 IF u.command_id IS NULL OR u.recipient IS DISTINCT FROM recipient THEN RAISE EXCEPTION 'FRIDAY_CHANGED' USING ERRCODE='P0001'; END IF;
 -- Outside review A9.1: under the job lock above, an update that a newer sent update has replaced never gets a link again,
 -- so a stale tab or a delayed replay can't end the newer update's link. Checked before anything is cancelled or revoked.
 IF EXISTS(SELECT 1 FROM app.v2_friday_update n WHERE n.tenant_id=t AND n.job_id=j AND n.action='send' AND n.command_id<>command
   AND (n.week>u.week OR (n.week=u.week AND (n.content_version>u.content_version OR (n.content_version=u.content_version AND n.sent_at>u.sent_at))))) THEN
  RAISE EXCEPTION 'FRIDAY_CHANGED' USING ERRCODE='P0001'; END IF;
 content:='customer-signin-reference.v1:'||t::text||'/'||j::text||'/'||c::text||'/'||split_part(content,'/',5);
 ts:=clock_timestamp();
 -- Outside review BA13-2: the same send again (a retry, or the original request replayed long after a withdrawal) never
 -- issues a second link. Looked up only now (the caller, firm and job are checked above), among this firm's own sends;
 -- requests carrying one send id for this firm wait here for each other, and the firm's unique send id is the backstop.
 PERFORM pg_advisory_xact_lock(hashtextextended('v2_pilot_friday_link|'||t::text||'|'||session_digest||'|'||send::text, 0));
 SELECT l.job_id, l.command_id, lower(ob.recipient) AS recipient INTO earlier FROM app.v2_pilot_friday_link l
   JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
   JOIN app.action_outbox ob ON (ob.tenant_id,ob.id)=(x.tenant_id,x.outbox_id)
  WHERE l.tenant_id=t AND l.firm_digest=session_digest AND l.send_id=send;
 IF FOUND THEN
  IF earlier.job_id IS DISTINCT FROM j OR earlier.command_id IS DISTINCT FROM command OR earlier.recipient IS DISTINCT FROM recipient THEN
   RAISE EXCEPTION 'COMMAND_CONFLICT' USING ERRCODE='P0001'; END IF;
  RAISE EXCEPTION 'FRIDAY_LINK_ALREADY_SENT' USING ERRCODE='P0001'; END IF;
 IF EXISTS(SELECT 1 FROM app.v2_pilot_friday_link l JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
   WHERE l.tenant_id=t AND l.command_id=command AND x.revoked_at IS NULL AND x.expires_at>ts) THEN
  RAISE EXCEPTION 'FRIDAY_LINK_ALREADY_SENT' USING ERRCODE='P0001'; END IF;
 -- An update that already had a link gets another only by a send naming its newest (ended) link: "Send a new link".
 SELECT l.grant_id INTO newest FROM app.v2_pilot_friday_link l JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
  WHERE l.tenant_id=t AND l.job_id=j AND l.command_id=command ORDER BY x.issued_at DESC, l.grant_id DESC LIMIT 1;
 IF replaces IS NULL AND newest IS NOT NULL THEN RAISE EXCEPTION 'FRIDAY_LINK_ENDED' USING ERRCODE='P0001'; END IF;
 IF replaces IS NOT NULL AND newest IS DISTINCT FROM replaces THEN RAISE EXCEPTION 'FRIDAY_CHANGED' USING ERRCODE='P0001'; END IF;
 IF EXISTS(SELECT 1 FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND issued_at>ts-interval '1 minute') THEN RAISE EXCEPTION 'CUSTOMER_LINK_RATE_LIMITED' USING ERRCODE='P0001'; END IF;
 -- A live link for an older Friday update on this job ends now. Quote and extra links stay.
 UPDATE app.action_outbox SET status='cancelled',updated_at=ts WHERE tenant_id=t AND status IN('pending','retryable') AND id IN(
  SELECT x.outbox_id FROM app.v2_pilot_friday_link l JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
   WHERE l.tenant_id=t AND l.job_id=j);
 UPDATE app.customer_portal_grant SET revoked_at=ts WHERE tenant_id=t AND job_id=j AND revoked_at IS NULL AND id IN(
  SELECT grant_id FROM app.v2_pilot_friday_link WHERE tenant_id=t AND job_id=j);
 hash:=encode(sha256(convert_to(content,'UTF8')),'hex');
 INSERT INTO app.decision(id,tenant_id,subject_type,subject_ref,action_type) VALUES(d,t,'customer_portal',g::text,'customer_portal.signin.send');
 INSERT INTO app.decision_resolution(id,tenant_id,decision_id,resolution,actor_membership_id) VALUES(res,t,d,'approved',m.id);
 INSERT INTO app.action_authorization(id,tenant_id,decision_id,resolution_id,actor_membership_id,action_type,recipient,content_hash,aggregate_revision,policy_version,expires_at)
 VALUES(a,t,d,res,m.id,'customer_portal.signin.send',recipient,hash,b.revision,'customer-link.pilot.v1',ts+interval '30 days');
 INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,recipient,content_hash,immutable_content,aggregate_revision,policy_version,authorization_expires_at)
 VALUES(o,t,a,'brevo_customer_link','customer-signin:'||g::text,'customer_portal.signin.send',recipient,hash,content,b.revision,'customer-link.pilot.v1',ts+interval '30 days');
 INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,issuer_membership_id,outbox_id,issued_at,expires_at)
 VALUES(t,g,m.account_id,j,c,b.id,b.customer_revision_id,link_digest,m.id,o,ts,ts+interval '30 days');
 INSERT INTO app.v2_pilot_friday_link(tenant_id,grant_id,job_id,command_id,week,content_hash,send_id,replaces_grant_id,firm_digest)
 VALUES(t,g,j,u.command_id,u.week,u.content_hash,send,replaces,session_digest);
 IF NOT app.customer_portal_current((SELECT x FROM app.customer_portal_grant x WHERE tenant_id=t AND id=g)) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM app.customer_portal_audit(t,g,'issued');
 RETURN o;
END;
END
$issue$;
  REVOKE ALL ON FUNCTION app.v2_pilot_issue_friday_link(uuid,uuid,uuid,text,text,text,uuid,text,uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_issue_friday_link(uuid,uuid,uuid,text,text,text,uuid,text,uuid,uuid) TO jobguard_runtime;

  -- 4. The builder's read: the newest Friday link on their own job.
  CREATE OR REPLACE FUNCTION app.v2_pilot_friday_link_state(t uuid, j uuid, session_digest text) RETURNS jsonb
   LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $state$
  DECLARE result jsonb;
  BEGIN
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot()
   THEN RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
   IF app.current_actor() IS NULL OR t IS DISTINCT FROM app.current_tenant()
    OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,t)) IS DISTINCT FROM app.current_actor()
    OR NOT EXISTS (SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest) THEN
    RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
   END IF;
   SELECT jsonb_build_object('linkId',g.id,'commandId',l.command_id,'week',l.week,'issuedAt',g.issued_at,'expiresAt',g.expires_at,
     'revoked',g.revoked_at IS NOT NULL,'status',o.status) INTO result
     FROM app.v2_pilot_friday_link l
     JOIN app.customer_portal_grant g ON (g.tenant_id,g.id)=(l.tenant_id,l.grant_id)
     JOIN app.action_outbox o ON (o.tenant_id,o.id)=(g.tenant_id,g.outbox_id)
    WHERE l.tenant_id=t AND l.job_id=j ORDER BY g.issued_at DESC LIMIT 1;
   RETURN result;
  END $state$;
  REVOKE ALL ON FUNCTION app.v2_pilot_friday_link_state(uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_friday_link_state(uuid,uuid,text) TO jobguard_runtime;

  -- 5. The customer's read: only the update this session's link was sent for (2348's quote facts checks), read only.
  CREATE OR REPLACE FUNCTION identity.v2_pilot_customer_friday(t uuid,j uuid,c uuid,digest text) RETURNS jsonb
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $friday$
  DECLARE job app.job; s app.customer_portal_session; l app.v2_pilot_friday_link; u app.v2_friday_update; doc app.quote_document_version;
  BEGIN
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN
    RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
   END IF;
   PERFORM set_config('app.tenant_id',t::text,true);
   PERFORM app.lp11_open_customer_scope(t,j,c,digest,'resolve');
   PERFORM identity.customer_portal_use(t,j,c,digest,NULL,'resolve');
   SELECT * INTO s FROM app.customer_portal_session WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest;
   SELECT * INTO l FROM app.v2_pilot_friday_link WHERE tenant_id=t AND grant_id=s.grant_id AND job_id=j;
   IF l.grant_id IS NULL THEN PERFORM app.lp11_close_customer_scope(); RETURN NULL; END IF;
   SELECT * INTO u FROM app.v2_friday_update WHERE tenant_id=t AND command_id=l.command_id AND job_id=j;
   SELECT * INTO job FROM app.job WHERE tenant_id=t AND id=j;
   SELECT * INTO doc FROM app.quote_document_version WHERE tenant_id=t AND job_id=j AND id=job.accepted_quote_version_id;
   PERFORM app.lp11_close_customer_scope();
   RETURN jsonb_build_object('version','pilot-customer-friday.v1','jobTitle',job.title,'firmName',doc.snapshot->'issuer'->>'name',
    'week',u.week,'sentAt',u.sent_at,'thisWeek',u.content->'thisWeek','nextWeek',u.content->'nextWeek');
  END $friday$;
  REVOKE ALL ON FUNCTION identity.v2_pilot_customer_friday(uuid,uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION identity.v2_pilot_customer_friday(uuid,uuid,uuid,text) TO jobguard_identity;
  RESET ROLE;
END $v2$;

COMMIT;
