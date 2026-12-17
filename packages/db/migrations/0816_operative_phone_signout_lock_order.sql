-- EP-C4b follow-up (#1302 desktop Codex P2, deadlock). A phone sign-out (PersistedAuthProvider.revokeSession)
-- updates its identity.session row first, and 0798's deferred trigger locks the linked contractor practice
-- session only at COMMIT: session row, then practice row. identity.operative_revoke_access (sign-out-everywhere,
-- member removal, contractor revocation, SCIM deactivation; 0806) locks the practice rows first and then
-- updates the identity sessions: practice row, then session row. A phone sign-out racing a sign-out-everywhere
-- for the same operative could deadlock and roll one back.
-- identity.operative_lock_linked_practice(token digest) locks every live practice session linked to that live
-- identity session, in session_id order, as 0806 does. The identity service calls it before it revokes a
-- session, so every revocation path takes the practice row before the session row. It returns nothing and
-- changes nothing; only jobguard_identity may call it.
BEGIN;

CREATE FUNCTION identity.operative_lock_linked_practice(p_token_digest char(64))
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM 1 FROM control_plane.contractor_practice_session x
  JOIN identity.operative_site_session l ON x.session_digest=l.practice_session_digest
  JOIN identity.session s ON s.id=l.identity_session_id
  WHERE s.token_digest=p_token_digest AND s.revoked_at IS NULL AND x.revoked_at IS NULL
  ORDER BY x.session_id FOR UPDATE OF x;
END $$;
ALTER FUNCTION identity.operative_lock_linked_practice(char) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_lock_linked_practice(char) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.operative_lock_linked_practice(char) TO jobguard_identity;

COMMIT;
