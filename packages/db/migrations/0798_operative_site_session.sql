-- EP-C4b (plan docs/planning/enterprise-r1-c4b-operative-site-plan.md, PR #1238).
-- A code-only operative who redeems a one-time code (0792) gets an identity session, but every
-- contractor site route authenticates the practice session cookie (jg_session). In the SAME redeem
-- transaction, the redeem path now mints one contractor practice session bound to the operative's own
-- membership, capped at the identity session's expiry, and links the two. All contractor authority
-- (membership active, contractor revocation, role, scope, assignment) is unchanged: the practice
-- session only names the membership. Revoking the identity session (phone sign-out, sign out
-- everywhere, a replacing redeem, emergency invalidation) revokes the linked practice session too.
-- Synthetic only, like 0792.
BEGIN;

CREATE TABLE identity.operative_site_session (
 identity_session_id uuid PRIMARY KEY REFERENCES identity.operative_session(session_id),
 practice_session_digest char(64) NOT NULL UNIQUE REFERENCES control_plane.contractor_practice_session(session_digest),
 tenant_id uuid NOT NULL, membership_id uuid NOT NULL,
 created_at timestamptz NOT NULL,
 FOREIGN KEY(tenant_id,membership_id) REFERENCES app.membership(tenant_id,id)
);
ALTER TABLE identity.operative_site_session OWNER TO jobguard_migration;
ALTER TABLE identity.operative_site_session ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON identity.operative_site_session FROM PUBLIC,jobguard_runtime,jobguard_infrastructure,jobguard_identity,jobguard_worker;

-- Called by the redeem path right after identity.operative_redeem_finish answered 'session', in the
-- same transaction. The identity session must be a code session created by THIS transaction (its
-- identity.session row's xmin is the current transaction id; a successful redeem deletes its window
-- row, so the window cannot prove it), live, and not linked yet. jobguard_identity may UPDATE
-- identity.session (revoked_at), so a no-op update could also give an older session a current xmin:
-- the source access code must therefore have been consumed by THIS transaction too, and only the
-- redeem definer can write that row (0797 revokes every table privilege on it).
CREATE FUNCTION identity.operative_site_session(p_identity_session uuid,p_practice uuid)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE os identity.operative_session; s identity.session; made_here boolean; d char(64); reading timestamptz;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'OPERATIVE_SYNTHETIC_ONLY' USING ERRCODE='42501'; END IF;
 SELECT * INTO os FROM identity.operative_session o WHERE o.session_id=p_identity_session;
 SELECT * INTO s FROM identity.session x WHERE x.id=p_identity_session FOR UPDATE;
 SELECT x.xmin::text=(pg_current_xact_id()::text::numeric % 4294967296)::text INTO made_here FROM identity.session x WHERE x.id=p_identity_session;
 IF made_here IS TRUE THEN
  SELECT a.consumed_at IS NOT NULL AND a.xmin::text=(pg_current_xact_id()::text::numeric % 4294967296)::text INTO made_here
   FROM identity.operative_access_code a WHERE a.id=os.source_code_id;
 END IF;
 reading:=clock_timestamp();
 IF p_practice IS NULL OR os.session_id IS NULL OR s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at<=reading
  OR made_here IS NOT TRUE
  OR EXISTS(SELECT 1 FROM identity.operative_site_session l WHERE l.identity_session_id=p_identity_session)
 THEN RAISE EXCEPTION 'OPERATIVE_REDEEM_REFUSED' USING ERRCODE='42501'; END IF;
 d:=app.contractor_practice_session_digest(p_practice);
 INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
  VALUES(gen_random_uuid(),os.tenant_id,os.membership_id,os.user_id,d,reading,s.expires_at);
 INSERT INTO identity.operative_site_session(identity_session_id,practice_session_digest,tenant_id,membership_id,created_at)
  VALUES(p_identity_session,d,os.tenant_id,os.membership_id,reading);
END $$;
ALTER FUNCTION identity.operative_site_session(uuid,uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_site_session(uuid,uuid) FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure,jobguard_worker;
GRANT EXECUTE ON FUNCTION identity.operative_site_session(uuid,uuid) TO jobguard_identity;

-- LP-11: the revocation audit is written with no bound request when nobody is bound (phone sign-out,
-- a replacing redeem, emergency invalidation). It reuses 0765's practice-revocation scope:
-- control_plane.lp11_practice_revoke_audit, keyed by (transaction, practice session), already admits
-- exactly that event through app.lp11_practice_revoke_event in the audit writer and integrity policies,
-- and the deferred practice-session audit check deletes the row at commit once it has found the event.
-- The only addition is the audit head of that tenant, for that transaction.
CREATE FUNCTION app.lp11_operative_site_head(t uuid) RETURNS boolean
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT FROM control_plane.lp11_practice_revoke_audit r
  WHERE r.transaction_id=pg_current_xact_id_if_assigned() AND r.tenant_id=t)
$$;
ALTER FUNCTION app.lp11_operative_site_head(uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.lp11_operative_site_head(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lp11_operative_site_head(uuid) TO jobguard_audit_writer;
CREATE POLICY lp11_operative_site_head ON audit_control.audit_head TO jobguard_audit_writer
 USING (app.lp11_operative_site_head(tenant_id)) WITH CHECK (app.lp11_operative_site_head(tenant_id));

-- Every way an identity session ends sets identity.session.revoked_at. The linked practice session is
-- revoked at COMMIT, by a deferred constraint trigger, so the audit head is locked last (AGENTS.md 5.4):
-- after every domain lock the transaction takes (a redeem's new sessions, a multi-row sign-out) and
-- before 0765's deferred practice-session audit check, which this revocation queues behind it.
-- (Expiry needs nothing: both sessions share one expiry.)
CREATE FUNCTION identity.operative_site_session_end() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p control_plane.contractor_practice_session; caller_tenant text:=current_setting('app.tenant_id',true); event uuid:=gen_random_uuid(); reading timestamptz;
BEGIN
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
ALTER FUNCTION identity.operative_site_session_end() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_site_session_end() FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure,jobguard_worker;
CREATE CONSTRAINT TRIGGER operative_site_session_end AFTER UPDATE OF revoked_at ON identity.session
 DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION identity.operative_site_session_end();

COMMIT;
