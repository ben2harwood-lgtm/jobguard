-- EP-C4 hardening (LATER items from #1213 Neon and #1291 pre-review). Same signatures, owners and ACLs.
-- 1. identity.operative_issue_code rechecks app.mon8_require_feature(owner,'operative_roles') like
--    operative_add, so no new code is issued once the company's operative entitlement has ended.
-- 2. identity.operative_redeem_begin refuses a NULL p_ip_limit (NULL NOT BETWEEN 1 AND 1000 is NULL, so a
--    direct SQL caller could have skipped the per-address limit; the app always sends 1..1000).
-- 3. identity.operative_site_session_end returns at once for an identity session with no linked practice
--    session (every non-operative sign-out fires it), before taking any lock.
BEGIN;

CREATE OR REPLACE FUNCTION identity.operative_issue_code(p_session_digest char(64),p_tenant uuid,p_membership uuid,
 p_code uuid,p_selector text,p_digest text,p_key_version integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; marker identity.code_only_user; expires timestamptz; audit_id uuid;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,false);
 -- 0802: a reissue needs the same live operative_roles entitlement as operative_add (#1213 Neon LATER 2).
 PERFORM app.mon8_require_feature(owner_row.id,'operative_roles');
 marker:=identity.operative_target(owner_row,p_membership);
 IF (SELECT count(*) FROM identity.operative_access_code c WHERE c.membership_id=p_membership
  AND c.issued_at>clock_timestamp()-interval '1 hour')>=5 THEN
  RAISE EXCEPTION 'OPERATIVE_REISSUE_LIMIT' USING ERRCODE='42501';
 END IF;
 expires:=identity.operative_insert_code(marker,owner_row.id,p_code,p_selector,p_digest,p_key_version);
 audit_id:=identity.operative_seal(owner_row,'operative_code.issued',p_membership,jsonb_build_object('codeId',p_code));
 RETURN jsonb_build_object('version','operative-access-result.v1','membershipId',p_membership,'codeId',p_code,
  'expiresAt',expires,'auditId',audit_id);
END $$;

CREATE OR REPLACE FUNCTION identity.operative_redeem_begin(p_selector text,p_ip_digest char(64),p_ip_limit integer)
 RETURNS TABLE(code_id uuid,key_version smallint,rate_limited boolean)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE probe identity.operative_access_code; c identity.operative_access_code;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'OPERATIVE_SYNTHETIC_ONLY' USING ERRCODE='42501'; END IF;
 IF current_setting('transaction_isolation')<>'read committed' OR p_ip_digest IS NULL OR p_ip_limit IS NULL OR p_ip_limit NOT BETWEEN 1 AND 1000 THEN
  RAISE EXCEPTION 'OPERATIVE_REDEEM_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('operative-redeem-ip:'||p_ip_digest,0));
 -- Only the last 10 minutes are ever counted. Spent rows older than a day are pruned for this
 -- address and, in a bounded batch, for every other address too.
 DELETE FROM identity.operative_redeem_window w WHERE w.ip_digest=p_ip_digest AND w.requested_at<clock_timestamp()-interval '1 day';
 DELETE FROM identity.operative_redeem_window w WHERE w.id IN (SELECT o.id FROM identity.operative_redeem_window o
  WHERE o.requested_at<clock_timestamp()-interval '1 day' ORDER BY o.requested_at LIMIT 50 FOR UPDATE SKIP LOCKED);
 IF (SELECT count(*) FROM identity.operative_redeem_window w WHERE w.ip_digest=p_ip_digest
  AND w.requested_at>clock_timestamp()-interval '10 minutes')>=p_ip_limit THEN
  RETURN QUERY SELECT NULL::uuid,1::smallint,true; RETURN;
 END IF;
 SELECT * INTO probe FROM identity.operative_access_code a WHERE a.selector=p_selector;
 IF NOT FOUND THEN
  INSERT INTO identity.operative_redeem_window(ip_digest,requested_at,transaction_id) VALUES(p_ip_digest,clock_timestamp(),pg_current_xact_id());
  RETURN QUERY SELECT NULL::uuid,1::smallint,false; RETURN;
 END IF;
 -- Tenant key 54 is taken by every membership revocation path (member_remove, contractor
 -- revocation, the owner actions here) before they touch the membership, so holding it
 -- serialises redeem against removal without a membership row lock (unbound, RLS-hidden).
 PERFORM pg_advisory_xact_lock(hashtextextended(probe.tenant_id::text,54));
 SELECT * INTO c FROM identity.operative_access_code a WHERE a.id=probe.id FOR UPDATE;
 -- Eligibility is decided once, in finish. The stored digest never leaves the database.
 INSERT INTO identity.operative_redeem_window(ip_digest,requested_at,transaction_id,code_id)
  VALUES(p_ip_digest,clock_timestamp(),pg_current_xact_id(),c.id);
 RETURN QUERY SELECT c.id,c.key_version,false;
END $$;

CREATE OR REPLACE FUNCTION identity.operative_site_session_end() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p control_plane.contractor_practice_session; caller_tenant text:=current_setting('app.tenant_id',true); event uuid:=gen_random_uuid(); reading timestamptz;
BEGIN
 -- 0802: most identity sessions have no linked practice session; leave at once (#1291 pre-review P2-2).
 IF NOT EXISTS (SELECT 1 FROM identity.operative_site_session l WHERE l.identity_session_id=NEW.id) THEN RETURN NULL; END IF;
 -- Lock order (pre-review P2-1): the first firing in a commit locks every live practice session linked to an
 -- identity session this transaction revoked, in session_id order, before any audit seal; later firings for
 -- the other rows of a multi-row sign-out find them already held. (Across tenants, as in invalidate-all, each
 -- tenant's head is still taken in row order.) A SET CONSTRAINTS ALL IMMEDIATE in the same transaction would
 -- fire this early; no path does that alongside an identity revocation.
 PERFORM 1 FROM control_plane.contractor_practice_session x JOIN identity.operative_site_session l ON x.session_digest=l.practice_session_digest
  JOIN identity.session s ON s.id=l.identity_session_id
  WHERE s.revoked_at IS NOT NULL AND x.revoked_at IS NULL AND s.xmin::text=(pg_current_xact_id()::text::numeric % 4294967296)::text
  ORDER BY x.session_id FOR UPDATE OF x;
 SELECT x.* INTO p FROM control_plane.contractor_practice_session x JOIN identity.operative_site_session l
  ON x.session_digest=l.practice_session_digest WHERE l.identity_session_id=NEW.id FOR UPDATE OF x;
 reading:=clock_timestamp();
 -- Revoke at this reading, never NEW.revoked_at: an already-expired identity session can be revoked.
 IF p.session_id IS NULL OR p.revoked_at IS NOT NULL OR p.expires_at<=reading OR p.created_at>reading THEN RETURN NULL; END IF;
 INSERT INTO control_plane.lp11_practice_revoke_audit VALUES(pg_current_xact_id(),p.tenant_id,p.session_id,p.membership_id);
 PERFORM set_config('app.tenant_id',p.tenant_id::text,true);
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id',event,'version','audit.v1',
  'actorRef','membership:'||p.membership_id::text,'eventType','contractor.practice_session.revoked',
  'subjectType','practice-session','subjectRef',p.session_id::text,
  'payload',jsonb_build_object('references',jsonb_build_object('identitySession',NEW.id::text,'cause','operative_identity_session_ended'),
   'classifications',jsonb_build_object('action','security')))),'lower_trust');
 UPDATE control_plane.contractor_practice_session x SET revoked_at=reading WHERE x.session_id=p.session_id;
 PERFORM set_config('app.tenant_id',coalesce(caller_tenant,''),true);
 RETURN NULL;
END $$;

COMMIT;
