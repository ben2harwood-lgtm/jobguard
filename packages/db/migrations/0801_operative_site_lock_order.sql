-- EP-C4b follow-up (desktop Codex P2 on #1291, deadlock). identity.operative_sign_out_everywhere seals
-- its audit (operative_seal) before COMMIT, and only then does 0798's deferred trigger lock the linked
-- practice sessions: audit head, then practice row. A concurrent contractor practice revoke takes the
-- practice row, then the audit head, so the two could deadlock and roll one back. The two routines that
-- revoke operative identity sessions, identity.operative_revoke_access (sign-out-everywhere, member removal,
-- contractor revocation, SCIM deactivation) and identity.operative_codes_on_sso (SSO-required, SSO emergency,
-- SCIM enable; their commands also seal an audit before COMMIT), now lock the linked practice sessions first.
-- Same signatures, owners and ACLs; nothing else changes.
BEGIN;

CREATE OR REPLACE FUNCTION identity.operative_revoke_access(p_tenant uuid,p_membership uuid,p_reason text,p_kill_sessions boolean)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE marker identity.code_only_user; code_id uuid; killed integer;
BEGIN
 SELECT * INTO marker FROM identity.code_only_user c WHERE c.tenant_id=p_tenant AND c.membership_id=p_membership;
 IF NOT FOUND THEN RETURN; END IF;
 FOR code_id IN UPDATE identity.operative_access_code SET revoked_at=clock_timestamp(),revoke_reason=p_reason
  WHERE membership_id=p_membership AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id LOOP
  INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative_code.revoked',code_id,clock_timestamp());
 END LOOP;
 IF p_kill_sessions THEN
  -- Lock order (0801): lock every live practice session linked to a session about to be revoked, in
  -- session_id order, BEFORE the identity revocation. 0798's deferred trigger then finds them held, so a
  -- caller that seals its own audit after this call (sign-out-everywhere) never takes a practice-session
  -- lock after the audit head, the reverse of a contractor practice revoke (practice row, then audit head).
  PERFORM 1 FROM control_plane.contractor_practice_session x
   JOIN identity.operative_site_session l ON x.session_digest=l.practice_session_digest
   JOIN identity.session s ON s.id=l.identity_session_id
   WHERE s.user_id=marker.user_id AND s.revoked_at IS NULL AND x.revoked_at IS NULL
   ORDER BY x.session_id FOR UPDATE OF x;
  UPDATE identity.session SET revoked_at=clock_timestamp() WHERE user_id=marker.user_id AND revoked_at IS NULL;
  GET DIAGNOSTICS killed = ROW_COUNT;
  IF killed>0 THEN
   INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative.sessions_revoked',p_membership,clock_timestamp());
  END IF;
 END IF;
END $$;
ALTER FUNCTION identity.operative_revoke_access(uuid,uuid,text,boolean) OWNER TO jobguard_migration;

CREATE OR REPLACE FUNCTION identity.operative_codes_on_sso() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE m uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text,54));
 INSERT INTO identity.operative_code_block(tenant_id,reason)
  VALUES(NEW.tenant_id,CASE WHEN TG_TABLE_NAME='scim2_binding' THEN 'scim' ELSE 'sso' END) ON CONFLICT DO NOTHING;
 FOR m IN SELECT c.membership_id FROM identity.code_only_user c WHERE c.tenant_id=NEW.tenant_id ORDER BY c.membership_id LOOP
  PERFORM identity.operative_revoke_access(NEW.tenant_id,m,'sso_enabled',false);
 END LOOP;
 -- Lock order (0801, pre-review P1): the SSO-required and SCIM commands seal their audit before COMMIT, so lock the
 -- linked practice sessions here, before this revocation, as operative_revoke_access does.
 PERFORM 1 FROM control_plane.contractor_practice_session x
  JOIN identity.operative_site_session l ON x.session_digest=l.practice_session_digest
  JOIN identity.operative_session os ON os.session_id=l.identity_session_id
  JOIN identity.session s ON s.id=os.session_id
  WHERE os.tenant_id=NEW.tenant_id AND s.revoked_at IS NULL AND x.revoked_at IS NULL
  ORDER BY x.session_id FOR UPDATE OF x;
 UPDATE identity.session s SET revoked_at=clock_timestamp()
  FROM identity.operative_session os
  WHERE os.tenant_id=NEW.tenant_id AND s.id=os.session_id AND s.revoked_at IS NULL;
 RETURN NULL;
END $$;
ALTER FUNCTION identity.operative_codes_on_sso() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_codes_on_sso() FROM PUBLIC;

COMMIT;
