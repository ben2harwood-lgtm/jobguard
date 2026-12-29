-- EP-C4 P3 hygiene (#1204 desktop review LATER). Membership ids are globally unique uuids, so nothing was
-- reachable across companies; this makes every operative access-code lookup carry its tenant key as well,
-- the same shape as the rest of the identity schema. Same signatures, owners and ACLs.
-- 1. The one-open-code unique index is keyed (tenant_id, membership_id).
-- 2. identity.operative_revoke_access revokes open codes by tenant_id and membership_id (0806 body otherwise).
-- 3. identity.operative_issue_code counts recent codes for the reissue limit by tenant_id (0802 body otherwise).
-- 4. identity.operative_roster's open-code and last-sign-in subqueries join on (tenant_id, membership_id).
BEGIN;

DROP INDEX identity.operative_access_code_one_open;
CREATE UNIQUE INDEX operative_access_code_one_open ON identity.operative_access_code(tenant_id,membership_id)
 WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE OR REPLACE FUNCTION identity.operative_revoke_access(p_tenant uuid,p_membership uuid,p_reason text,p_kill_sessions boolean)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE marker identity.code_only_user; code_id uuid; killed integer;
BEGIN
 SELECT * INTO marker FROM identity.code_only_user c WHERE c.tenant_id=p_tenant AND c.membership_id=p_membership;
 IF NOT FOUND THEN RETURN; END IF;
 FOR code_id IN UPDATE identity.operative_access_code SET revoked_at=clock_timestamp(),revoke_reason=p_reason
  WHERE tenant_id=p_tenant AND membership_id=p_membership AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id LOOP
  INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative_code.revoked',code_id,clock_timestamp());
 END LOOP;
 IF p_kill_sessions THEN
  -- Lock order (0803): lock every live practice session linked to a session about to be revoked, in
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

CREATE OR REPLACE FUNCTION identity.operative_issue_code(p_session_digest char(64),p_tenant uuid,p_membership uuid,
 p_code uuid,p_selector text,p_digest text,p_key_version integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; marker identity.code_only_user; expires timestamptz; audit_id uuid;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,false);
 -- 0802: a reissue needs the same live operative_roles entitlement as operative_add (#1213 Neon LATER 2).
 PERFORM app.mon8_require_feature(owner_row.id,'operative_roles');
 marker:=identity.operative_target(owner_row,p_membership);
 IF (SELECT count(*) FROM identity.operative_access_code c WHERE c.tenant_id=p_tenant AND c.membership_id=p_membership
  AND c.issued_at>clock_timestamp()-interval '1 hour')>=5 THEN
  RAISE EXCEPTION 'OPERATIVE_REISSUE_LIMIT' USING ERRCODE='42501';
 END IF;
 expires:=identity.operative_insert_code(marker,owner_row.id,p_code,p_selector,p_digest,p_key_version);
 audit_id:=identity.operative_seal(owner_row,'operative_code.issued',p_membership,jsonb_build_object('codeId',p_code));
 RETURN jsonb_build_object('version','operative-access-result.v1','membershipId',p_membership,'codeId',p_code,
  'expiresAt',expires,'auditId',audit_id);
END $$;

CREATE OR REPLACE FUNCTION identity.operative_roster(p_session_digest char(64),p_tenant uuid)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; rows jsonb; blocked boolean;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,true);
 blocked:=identity.operative_codes_blocked(p_tenant);
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'membershipId',c.membership_id,'displayName',c.display_name,'addedAt',c.created_at,
   'openCodeExpiresAt',(SELECT a.expires_at FROM identity.operative_access_code a WHERE (a.tenant_id,a.membership_id)=(c.tenant_id,c.membership_id)
     AND a.consumed_at IS NULL AND a.revoked_at IS NULL AND a.attempts<5 AND a.expires_at>clock_timestamp()),
   'lastSignInAt',(SELECT max(a.consumed_at) FROM identity.operative_access_code a WHERE (a.tenant_id,a.membership_id)=(c.tenant_id,c.membership_id)))
  ORDER BY c.display_name,c.membership_id),'[]'::jsonb) INTO rows
 FROM identity.code_only_user c JOIN app.membership m ON (m.tenant_id,m.id)=(c.tenant_id,c.membership_id)
 WHERE c.tenant_id=p_tenant AND c.account_id=owner_row.account_id AND m.revoked_at IS NULL
  AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE (r.tenant_id,r.membership_id)=(m.tenant_id,m.id));
 RETURN jsonb_build_object('version','operative-roster.v1','codesBlocked',blocked,'operatives',rows);
END $$;

COMMIT;
