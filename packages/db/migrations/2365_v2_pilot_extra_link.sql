-- v2-after: 2348_v2_pilot_customer_quote_link
-- CW-47 extras send (pilot only). Ben, 18 Dec 2026: from the 3 Jan pilot a builder may send an extra to their real
-- customer, only on the builder's own tap (card cmsg_017sAKPbdvcrmzH55hP5zkSL7S1GWS1wAUT3Q9A8TGGTeE), through the
-- same Brevo free-plan sender as the quote link (2348). Design: /mnt/project-files/jobguard-v2/cw47/extra-send-design.md.
-- 1. app.v2_pilot_extra_link binds ONE emailed link (a customer_portal_grant made by 2348's Brevo adapter and policy)
--    to ONE exact extra revision (id, revision, content hash, price). Only jobguard_migration owns or reads it.
-- 2. app.v2_pilot_issue_extra_link: the builder's own live job, a priced extra not yet agreed, at the revision the
--    builder is looking at, to the job's saved customer email (a real address). One live link per extra revision
--    (EXTRA_LINK_ALREADY_SENT), the same one-minute pace as the quote link, 30 days. An older link for the same extra
--    is ended. Other links on the job (another extra, the quote) are left alone. Returns the outbox action to deliver.
--    Outside review BA12-2: every link records the builder's command (unique per firm; requests carrying one command id
--    wait for each other), so one command issues at most one link, and an old request replayed after a withdrawal sends
--    nothing (EXTRA_LINK_ALREADY_SENT). The command is looked up only after the caller's session, firm and job are
--    checked, and only among the firm's own commands; the same id for another extra, revision or address is refused
--    (COMMAND_CONFLICT). A revision
--    that already had a link goes again only by a command naming that revision's newest, ended link (EXTRA_LINK_ENDED
--    otherwise), at most once per ended link.
-- 3. app.v2_pilot_extra_link_state: the builder's read of the newest link per extra. Withdrawing names ONE link with
--    2348's app.v2_pilot_withdraw_customer_link (unchanged).
-- 4. identity.v2_pilot_customer_extra: the customer's read of the ONE extra their link was sent for, and nothing else.
-- 5. A session opened from an extra link may agree to that exact extra revision only (a trigger on
--    app.variation_approval; main's identity.customer_variation is unchanged). Sessions from other links are unchanged.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regprocedure('app.v2_pilot_withdraw_customer_link(uuid,uuid,text,uuid)') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  -- 1. The binding. Insert-only; nobody but the definers below reads or writes it.
  CREATE TABLE IF NOT EXISTS app.v2_pilot_extra_link (
    tenant_id uuid NOT NULL, grant_id uuid NOT NULL, job_id uuid NOT NULL, variation_id uuid NOT NULL,
    revision_id uuid NOT NULL, revision integer NOT NULL CHECK (revision > 0),
    content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'), signed_delta_pence bigint NOT NULL,
    -- Outside review P1: the VAT the customer is asked to agree to, fixed when the builder sends (never worked out again).
    vat_charged boolean NOT NULL, vat_pence bigint NOT NULL, total_pence bigint NOT NULL,
    CHECK (total_pence = signed_delta_pence + vat_pence), CHECK (vat_charged OR vat_pence = 0),
    -- Outside review BA12-2: the builder's command behind this link, and the ended link it replaces (if any).
    -- firm_digest is the builder's practice session digest (the job carries it): one command id per firm.
    command_id uuid NOT NULL, replaces_grant_id uuid, firm_digest text NOT NULL,
    CONSTRAINT v2_pilot_extra_link_firm_command UNIQUE (tenant_id, firm_digest, command_id), UNIQUE (tenant_id, replaces_grant_id), CHECK (replaces_grant_id IS DISTINCT FROM grant_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, grant_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES app.customer_portal_grant (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id, variation_id) REFERENCES app.variation (tenant_id, job_id, id),
    FOREIGN KEY (tenant_id, job_id, revision_id) REFERENCES app.variation_revision (tenant_id, job_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_pilot_extra_link_revision ON app.v2_pilot_extra_link (tenant_id, revision_id);
  CREATE INDEX IF NOT EXISTS v2_pilot_extra_link_job ON app.v2_pilot_extra_link (tenant_id, job_id, variation_id);
  REVOKE ALL ON TABLE app.v2_pilot_extra_link FROM PUBLIC;
  ALTER TABLE app.v2_pilot_extra_link ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_extra_link FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_pilot_extra_link_definer ON app.v2_pilot_extra_link;
  CREATE POLICY v2_pilot_extra_link_definer ON app.v2_pilot_extra_link TO jobguard_migration USING (true) WITH CHECK (true);
  CREATE OR REPLACE FUNCTION app.v2_pilot_extra_link_immutable() RETURNS trigger
   LANGUAGE plpgsql SET search_path=pg_catalog AS $immutable$
  BEGIN RAISE EXCEPTION 'PILOT_EXTRA_LINK_IMMUTABLE' USING ERRCODE='42501'; END $immutable$;
  REVOKE ALL ON FUNCTION app.v2_pilot_extra_link_immutable() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_pilot_extra_link_immutable BEFORE UPDATE OR DELETE ON app.v2_pilot_extra_link
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_extra_link_immutable();

  -- 2. The issuer: 2348's request binding and owner checks, for a priced extra on the builder's own live job.
  -- Outside review P1: an extra's VAT follows the accepted quote's explicit VAT mark (CW-11c's noVat), never the
  -- amount of tax that quote happened to carry (a fully discounted quote has none). Standard rate otherwise, as the
  -- final account charges it (core candidateM1TaxPolicy: net / 5 half up; net / 5 never ends in a half, so round()
  -- agrees for credits too). No accepted quote: nothing to follow, so nothing is sent.
  CREATE OR REPLACE FUNCTION app.v2_pilot_extra_vat(snapshot jsonb, net bigint,
    OUT vat_charged boolean, OUT vat_pence bigint, OUT total_pence bigint)
   LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $vat$
  BEGIN
   IF snapshot IS NULL OR net IS NULL THEN RAISE EXCEPTION 'EXTRA_CHANGED' USING ERRCODE='P0001'; END IF;
   vat_charged:=coalesce(snapshot->>'noVat','false')<>'true';
   vat_pence:=CASE WHEN vat_charged THEN round(net::numeric/5)::bigint ELSE 0 END;
   total_pence:=net+vat_pence;
  END $vat$;
  REVOKE ALL ON FUNCTION app.v2_pilot_extra_vat(jsonb,bigint) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_extra_vat(jsonb,bigint) TO jobguard_runtime;
  DROP FUNCTION IF EXISTS app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer);
  DROP FUNCTION IF EXISTS app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer,bigint);
  DROP FUNCTION IF EXISTS app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer,bigint,text);
  -- Outside review A9.2: expected_recipient is the address the builder confirmed; it is compared with the locked binding's email.
  CREATE OR REPLACE FUNCTION app.v2_pilot_issue_extra_link(t uuid, j uuid, c uuid, session_digest text, link_digest text, content text,
    extra uuid, extra_revision integer, expected_total bigint, expected_recipient text, command uuid, replaces uuid) RETURNS uuid
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $issue$
BEGIN
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR t IS DISTINCT FROM app.current_tenant()
  OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,app.current_tenant())) IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE actor record; m app.membership; b app.job_party_binding; recipient text; v app.variation; r app.variation_revision;
 doc app.quote_document_version; price record;
 g uuid:=gen_random_uuid(); o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); res uuid:=gen_random_uuid(); a uuid:=gen_random_uuid();
 ts timestamptz; hash text; newest uuid; earlier record;
BEGIN
 IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
 IF command IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- Before the final account only: once it is locked, extras take main's post-lock path, which the pilot doesn't email.
 IF EXISTS(SELECT 1 FROM app.final_account_lock WHERE tenant_id=t AND job_id=j) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT membership_id AS member_id,identity_user_id AS user_id INTO actor FROM app.authenticate_practice_session(session_digest,t);
 IF actor.member_id IS NULL OR app.current_tenant() IS DISTINCT FROM t OR app.current_actor() IS DISTINCT FROM actor.member_id
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
 SELECT * INTO m FROM app.membership WHERE tenant_id=t AND id=actor.member_id AND role='owner' AND revoked_at IS NULL AND(expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE;
 IF m.id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
 PERFORM 1 FROM control_plane.practice_session WHERE token_digest=session_digest FOR SHARE;
 -- After the lock waits: the same owner and session, the builder's own job, live, no final account.
 IF NOT EXISTS(SELECT 1 FROM app.authenticate_practice_session(session_digest,t) s
   WHERE s.membership_id=m.id AND s.identity_user_id=m.identity_user_id)
  OR app.current_actor() IS DISTINCT FROM m.id OR app.current_tenant() IS DISTINCT FROM t
  OR NOT EXISTS(SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest
   AND provenance='system_generated_quote' AND status='live')
  OR EXISTS(SELECT 1 FROM app.final_account_lock WHERE tenant_id=t AND job_id=j)
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- The extra: on this job, priced, at the revision the builder is looking at, not agreed or turned down.
 SELECT * INTO v FROM app.variation WHERE tenant_id=t AND job_id=j AND id=extra FOR UPDATE;
 SELECT * INTO r FROM app.variation_revision WHERE tenant_id=t AND job_id=j AND variation_id=v.id AND id=v.current_revision_id;
 IF v.id IS NULL OR v.state<>'priced' OR r.id IS NULL OR extra_revision IS NULL OR r.revision<>extra_revision
  OR EXISTS(SELECT 1 FROM app.variation_approval WHERE tenant_id=t AND revision_id=r.id)
  OR EXISTS(SELECT 1 FROM app.variation_rejection WHERE tenant_id=t AND revision_id=r.id)
  THEN RAISE EXCEPTION 'EXTRA_CHANGED' USING ERRCODE='P0001'; END IF;
 -- The price the customer will agree to, with VAT as the accepted quote set it, must be the total the builder saw.
 SELECT d.* INTO doc FROM app.job jb JOIN app.quote_document_version d ON (d.tenant_id,d.job_id,d.id)=(jb.tenant_id,jb.id,jb.accepted_quote_version_id)
  WHERE jb.tenant_id=t AND jb.id=j;
 SELECT * INTO price FROM app.v2_pilot_extra_vat(doc.snapshot,r.signed_delta_pence);
 IF expected_total IS DISTINCT FROM price.total_pence THEN RAISE EXCEPTION 'EXTRA_CHANGED' USING ERRCODE='P0001'; END IF;
 -- The job's saved customer, a real address.
 SELECT bnd.* INTO b FROM app.job_party_current pc JOIN app.job_party_binding bnd ON(bnd.tenant_id,bnd.job_id,bnd.id)=(pc.tenant_id,pc.job_id,pc.binding_id)
 WHERE pc.tenant_id=t AND pc.job_id=j AND bnd.customer_id=c FOR SHARE OF pc;
 SELECT lower(payload->>'email') INTO recipient FROM app.customer_revision WHERE tenant_id=t AND id=b.customer_revision_id;
 IF b.id IS NULL OR recipient IS NULL OR recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' OR recipient ~ '\.invalid$'
  OR link_digest IS NULL OR link_digest !~ '^[a-f0-9]{64}$' OR content IS NULL OR length(content)>4096
  OR content !~ ('^customer-extra-signin-reference\.v1:'||t::text||'/'||j::text||'/'||c::text||'/'||r.id::text||'/[A-Za-z0-9_-]{43}$')
  THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- The address read under the binding lock must be the one the builder confirmed, before any grant or outbox row.
 IF expected_recipient IS NULL OR lower(btrim(expected_recipient)) IS DISTINCT FROM recipient THEN
  RAISE EXCEPTION 'EXTRA_CHANGED' USING ERRCODE='P0001'; END IF;
 -- Persist the same independent delivery reference the quote link uses, so the bearer derives the same way.
 content:='customer-signin-reference.v1:'||t::text||'/'||j::text||'/'||c::text||'/'||split_part(content,'/',5);
 ts:=clock_timestamp();
 -- Outside review BA12-2: the same command again (a retry, or an old request replayed long after a withdrawal) never
 -- issues a second link, whatever happened to the first. Looked up only now (the caller, firm and job are checked above),
 -- among this firm's own commands. Requests carrying one command id for this firm wait here for each other, so two sent
 -- at the same moment for different jobs can't both pass; the firm's unique command id is the backstop.
 PERFORM pg_advisory_xact_lock(hashtextextended('v2_pilot_extra_link|'||t::text||'|'||session_digest||'|'||command::text, 0));
 SELECT l.job_id, l.revision_id, lower(ob.recipient) AS recipient INTO earlier FROM app.v2_pilot_extra_link l
   JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
   JOIN app.action_outbox ob ON (ob.tenant_id,ob.id)=(x.tenant_id,x.outbox_id)
  WHERE l.tenant_id=t AND l.firm_digest=session_digest AND l.command_id=command;
 IF FOUND THEN
  -- The same id for another job, extra revision or address is a different request: refused, nothing sent.
  IF earlier.job_id IS DISTINCT FROM j OR earlier.revision_id IS DISTINCT FROM r.id OR earlier.recipient IS DISTINCT FROM recipient THEN
   RAISE EXCEPTION 'COMMAND_CONFLICT' USING ERRCODE='P0001'; END IF;
  RAISE EXCEPTION 'EXTRA_LINK_ALREADY_SENT' USING ERRCODE='P0001'; END IF;
 -- One tap, one email: a live link for this exact extra revision was already sent, so nothing is sent again.
 IF EXISTS(SELECT 1 FROM app.v2_pilot_extra_link l JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
   WHERE l.tenant_id=t AND l.revision_id=r.id AND x.revoked_at IS NULL AND x.expires_at>ts) THEN
  RAISE EXCEPTION 'EXTRA_LINK_ALREADY_SENT' USING ERRCODE='P0001'; END IF;
 -- A revision that was already sent goes again only by naming its newest (ended) link: the builder's "Send a new link".
 SELECT l.grant_id INTO newest FROM app.v2_pilot_extra_link l JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
  WHERE l.tenant_id=t AND l.revision_id=r.id ORDER BY x.issued_at DESC, l.grant_id DESC LIMIT 1;
 IF replaces IS NULL AND newest IS NOT NULL THEN RAISE EXCEPTION 'EXTRA_LINK_ENDED' USING ERRCODE='P0001'; END IF;
 IF replaces IS NOT NULL AND newest IS DISTINCT FROM replaces THEN RAISE EXCEPTION 'EXTRA_CHANGED' USING ERRCODE='P0001'; END IF;
 IF EXISTS(SELECT 1 FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND issued_at>ts-interval '1 minute') THEN RAISE EXCEPTION 'CUSTOMER_LINK_RATE_LIMITED' USING ERRCODE='P0001'; END IF;
 -- An older link for the same extra (an earlier revision) ends now. Links for other extras and the quote stay.
 UPDATE app.action_outbox SET status='cancelled',updated_at=ts WHERE tenant_id=t AND status IN('pending','retryable') AND id IN(
  SELECT x.outbox_id FROM app.v2_pilot_extra_link l JOIN app.customer_portal_grant x ON (x.tenant_id,x.id)=(l.tenant_id,l.grant_id)
   WHERE l.tenant_id=t AND l.job_id=j AND l.variation_id=v.id);
 UPDATE app.customer_portal_grant SET revoked_at=ts WHERE tenant_id=t AND job_id=j AND revoked_at IS NULL AND id IN(
  SELECT grant_id FROM app.v2_pilot_extra_link WHERE tenant_id=t AND job_id=j AND variation_id=v.id);
 hash:=encode(sha256(convert_to(content,'UTF8')),'hex');
 INSERT INTO app.decision(id,tenant_id,subject_type,subject_ref,action_type) VALUES(d,t,'customer_portal',g::text,'customer_portal.signin.send');
 INSERT INTO app.decision_resolution(id,tenant_id,decision_id,resolution,actor_membership_id) VALUES(res,t,d,'approved',m.id);
 INSERT INTO app.action_authorization(id,tenant_id,decision_id,resolution_id,actor_membership_id,action_type,recipient,content_hash,aggregate_revision,policy_version,expires_at)
 VALUES(a,t,d,res,m.id,'customer_portal.signin.send',recipient,hash,b.revision,'customer-link.pilot.v1',ts+interval '30 days');
 INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,recipient,content_hash,immutable_content,aggregate_revision,policy_version,authorization_expires_at)
 VALUES(o,t,a,'brevo_customer_link','customer-signin:'||g::text,'customer_portal.signin.send',recipient,hash,content,b.revision,'customer-link.pilot.v1',ts+interval '30 days');
 INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,issuer_membership_id,outbox_id,issued_at,expires_at)
 VALUES(t,g,m.account_id,j,c,b.id,b.customer_revision_id,link_digest,m.id,o,ts,ts+interval '30 days');
 INSERT INTO app.v2_pilot_extra_link(tenant_id,grant_id,job_id,variation_id,revision_id,revision,content_hash,signed_delta_pence,vat_charged,vat_pence,total_pence,command_id,replaces_grant_id,firm_digest)
 VALUES(t,g,j,v.id,r.id,r.revision,r.content_hash,r.signed_delta_pence,price.vat_charged,price.vat_pence,price.total_pence,command,replaces,session_digest);
 IF NOT app.customer_portal_current((SELECT x FROM app.customer_portal_grant x WHERE tenant_id=t AND id=g)) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM app.customer_portal_audit(t,g,'issued');
 RETURN o;
END;
END
$issue$;
  REVOKE ALL ON FUNCTION app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer,bigint,text,uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer,bigint,text,uuid,uuid) TO jobguard_runtime;

  -- 3. The builder's read: the newest link for each extra on their own job, and whether the customer agreed to it.
  CREATE OR REPLACE FUNCTION app.v2_pilot_extra_link_state(t uuid, j uuid, session_digest text) RETURNS jsonb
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
   SELECT coalesce(jsonb_agg(x.item ORDER BY x.issued_at DESC),'[]'::jsonb) INTO result FROM (
    SELECT DISTINCT ON (l.variation_id) g.issued_at, jsonb_build_object('linkId',g.id,'extraId',l.variation_id,'revision',l.revision,
      'issuedAt',g.issued_at,'expiresAt',g.expires_at,'revoked',g.revoked_at IS NOT NULL,'status',o.status,
      'agreedAt',(SELECT va.approved_at FROM app.variation_approval va JOIN app.customer_variation_approval cva
        ON (cva.tenant_id,cva.variation_approval_id)=(va.tenant_id,va.id)
        JOIN app.customer_portal_session s ON (s.tenant_id,s.id)=(cva.tenant_id,cva.customer_session_id)
        WHERE va.tenant_id=t AND va.revision_id=l.revision_id AND s.grant_id=g.id)) AS item
     FROM app.v2_pilot_extra_link l
     JOIN app.customer_portal_grant g ON (g.tenant_id,g.id)=(l.tenant_id,l.grant_id)
     JOIN app.action_outbox o ON (o.tenant_id,o.id)=(g.tenant_id,g.outbox_id)
    WHERE l.tenant_id=t AND l.job_id=j
    ORDER BY l.variation_id, g.issued_at DESC) x;
   RETURN result;
  END $state$;
  REVOKE ALL ON FUNCTION app.v2_pilot_extra_link_state(uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_extra_link_state(uuid,uuid,text) TO jobguard_runtime;

  -- 4. The customer's read: only the extra this session's link was sent for (the same checks as 2348's quote facts read),
  --    with the firm and the VAT treatment of the job's accepted quote, so the extra shows VAT exactly when the quote did.
  CREATE OR REPLACE FUNCTION identity.v2_pilot_customer_extra(t uuid,j uuid,c uuid,digest text) RETURNS jsonb
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $extra$
  DECLARE job app.job; s app.customer_portal_session; l app.v2_pilot_extra_link; v app.variation; r app.variation_revision;
   doc app.quote_document_version; agreed timestamptz; recorded timestamptz; result jsonb;
  BEGIN
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN
    RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
   END IF;
   PERFORM set_config('app.tenant_id',t::text,true);
   PERFORM app.lp11_open_customer_scope(t,j,c,digest,'resolve');
   PERFORM identity.customer_portal_use(t,j,c,digest,NULL,'resolve');
   PERFORM app.lp11_customer_operation('variation');
   SELECT * INTO s FROM app.customer_portal_session WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest;
   SELECT * INTO l FROM app.v2_pilot_extra_link WHERE tenant_id=t AND grant_id=s.grant_id AND job_id=j;
   IF l.grant_id IS NULL THEN PERFORM app.lp11_close_customer_scope(); RETURN NULL; END IF;
   SELECT * INTO job FROM app.job WHERE tenant_id=t AND id=j;
   SELECT * INTO v FROM app.variation WHERE tenant_id=t AND job_id=j AND id=l.variation_id;
   SELECT * INTO r FROM app.variation_revision WHERE tenant_id=t AND job_id=j AND id=l.revision_id;
   SELECT * INTO doc FROM app.quote_document_version WHERE tenant_id=t AND job_id=j AND id=job.accepted_quote_version_id;
   -- Outside review BA12-1: "you agreed" only for the customer's own answer through this link; an approval the builder
   -- recorded by hand (or any other way) is shown as the builder's record, never as the customer's own agreement.
   SELECT va.approved_at INTO agreed FROM app.variation_approval va
     JOIN app.customer_variation_approval cva ON (cva.tenant_id,cva.variation_approval_id)=(va.tenant_id,va.id)
     JOIN app.customer_portal_session cs ON (cs.tenant_id,cs.id)=(cva.tenant_id,cva.customer_session_id)
    WHERE va.tenant_id=t AND va.revision_id=l.revision_id AND va.method='customer_authenticated' AND cs.grant_id=l.grant_id;
   IF agreed IS NULL THEN
    SELECT va.approved_at INTO recorded FROM app.variation_approval va WHERE va.tenant_id=t AND va.revision_id=l.revision_id;
   END IF;
   result:=jsonb_build_object('version','pilot-customer-extra.v1','jobId',j,'jobRevision',job.revision,'jobTitle',job.title,
    'firmName',doc.snapshot->'issuer'->>'name','reference',doc.snapshot->>'reference',
    -- Outside review P1: the VAT and total stored when the builder sent it, exactly what the customer agrees to.
    'vatCharged',l.vat_charged,
    'extra',jsonb_build_object('id',l.variation_id,'revision',l.revision,'hash',l.content_hash,'description',r.description,
      'amount',jsonb_build_object('pence',l.signed_delta_pence,'currency','GBP'),
      'vatPence',l.vat_pence,'totalPence',l.total_pence),
    -- Still the extra's current revision and open for an answer; otherwise the page asks for a new link.
    'current',v.current_revision_id=l.revision_id AND v.state IN('priced','approved')
      AND NOT EXISTS(SELECT 1 FROM app.variation_rejection x WHERE x.tenant_id=t AND x.revision_id=l.revision_id),
    'agreedAt',agreed,'recordedAt',recorded);
   PERFORM app.lp11_close_customer_scope();
   RETURN result;
  END $extra$;
  REVOKE ALL ON FUNCTION identity.v2_pilot_customer_extra(uuid,uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION identity.v2_pilot_customer_extra(uuid,uuid,uuid,text) TO jobguard_identity;

  -- 5. A session opened from an extra link agrees to that exact extra revision only. main's customer_variation writes
  --    its provenance row (customer_variation_approval: approval id + session) before the approval, so the approval
  --    insert can find the session's link here. In the pilot, customer approvals from any other session are refused.
  CREATE OR REPLACE FUNCTION app.v2_pilot_extra_link_approval_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $guard$
  DECLARE bound uuid;
  BEGIN
   IF NEW.method IS DISTINCT FROM 'customer_authenticated' THEN RETURN NEW; END IF;
   SELECT l.revision_id INTO bound FROM app.customer_variation_approval cva
     JOIN app.customer_portal_session s ON (s.tenant_id,s.id)=(cva.tenant_id,cva.customer_session_id)
     JOIN app.v2_pilot_extra_link l ON (l.tenant_id,l.grant_id)=(s.tenant_id,s.grant_id)
    WHERE cva.tenant_id=NEW.tenant_id AND cva.variation_approval_id=NEW.id;
   -- In the pilot a customer may agree to an extra only through that extra's own link: an approval with no extra link
   -- behind it (the quote link's session, or no provenance row at all) is refused, so an extra the builder never sent
   -- can't be agreed (pre-review P2). Rehearsal keeps main's behaviour.
   IF bound IS NULL THEN
    IF app.v2_is_pilot() THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   ELSIF bound IS DISTINCT FROM NEW.revision_id THEN
    RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END $guard$;
  REVOKE ALL ON FUNCTION app.v2_pilot_extra_link_approval_guard() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_pilot_extra_link_approval_guard BEFORE INSERT ON app.variation_approval
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_extra_link_approval_guard();
  RESET ROLE;
END $v2$;

COMMIT;
