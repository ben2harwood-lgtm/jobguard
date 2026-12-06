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
-- row, so the window cannot prove it), live, and not linked yet.
CREATE FUNCTION identity.operative_site_session(p_identity_session uuid,p_practice uuid)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE os identity.operative_session; s identity.session; made_here boolean; d char(64); reading timestamptz;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'OPERATIVE_SYNTHETIC_ONLY' USING ERRCODE='42501'; END IF;
 SELECT * INTO os FROM identity.operative_session o WHERE o.session_id=p_identity_session;
 SELECT * INTO s FROM identity.session x WHERE x.id=p_identity_session FOR UPDATE;
 SELECT x.xmin::text=(pg_current_xact_id()::text::numeric % 4294967296)::text INTO made_here FROM identity.session x WHERE x.id=p_identity_session;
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
-- a replacing redeem, emergency invalidation). As for other unbound audit paths (0765 visit refusals),
-- a transaction-scoped row names exactly which event, practice session and tenant may be sealed, and
-- the audit writer and head policies accept only that.
CREATE UNLOGGED TABLE control_plane.lp11_operative_site_scope (
 transaction_id xid8 NOT NULL,
 event_id uuid NOT NULL,
 tenant_id uuid NOT NULL,
 practice_session_id uuid NOT NULL,
 membership_id uuid NOT NULL,
 PRIMARY KEY(transaction_id,event_id)
);
ALTER TABLE control_plane.lp11_operative_site_scope OWNER TO jobguard_migration;
REVOKE ALL ON TABLE control_plane.lp11_operative_site_scope FROM PUBLIC;

CREATE FUNCTION app.lp11_operative_site_tenant(resource text,key uuid,subject text,actor text) RETURNS uuid
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT r.tenant_id FROM control_plane.lp11_operative_site_scope r
 WHERE r.transaction_id=pg_current_xact_id_if_assigned()
  AND CASE resource
   WHEN 'event' THEN r.event_id=key AND subject=r.practice_session_id::text AND actor='membership:'||r.membership_id::text
   WHEN 'head' THEN r.tenant_id=key
   ELSE false END
 LIMIT 1
$$;
ALTER FUNCTION app.lp11_operative_site_tenant(text,uuid,text,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.lp11_operative_site_tenant(text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lp11_operative_site_tenant(text,uuid,text,text) TO jobguard_audit_writer,jobguard_migration;
CREATE POLICY lp11_operative_site_audit ON app.audit_event TO jobguard_audit_writer
 USING (subject_type='practice-session' AND app.lp11_audit_event_type(audit_event)='contractor.practice_session.revoked'
  AND tenant_id=app.lp11_operative_site_tenant('event',id,subject_ref,actor_ref))
 WITH CHECK (subject_type='practice-session' AND app.lp11_audit_event_type(audit_event)='contractor.practice_session.revoked'
  AND tenant_id=app.lp11_operative_site_tenant('event',id,subject_ref,actor_ref));
-- The deferred require_audit check (owned by jobguard_migration) must find that event at commit.
CREATE POLICY lp11_operative_site_audit_find ON app.audit_event FOR SELECT TO jobguard_migration
 USING (subject_type='practice-session' AND app.lp11_audit_event_type(audit_event)='contractor.practice_session.revoked'
  AND tenant_id=app.lp11_operative_site_tenant('event',id,subject_ref,actor_ref));
CREATE POLICY lp11_operative_site_head ON audit_control.audit_head TO jobguard_audit_writer
 USING (tenant_id=app.lp11_operative_site_tenant('head',tenant_id,NULL,NULL))
 WITH CHECK (tenant_id=app.lp11_operative_site_tenant('head',tenant_id,NULL,NULL));

-- Every way an identity session ends sets identity.session.revoked_at; the linked practice session is
-- revoked in the same statement, with its audit event. (Expiry needs nothing: both share one expiry.)
CREATE FUNCTION identity.operative_site_session_end() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p control_plane.contractor_practice_session; caller_tenant text:=current_setting('app.tenant_id',true); event uuid:=gen_random_uuid();
BEGIN
 SELECT x.* INTO p FROM control_plane.contractor_practice_session x JOIN identity.operative_site_session l
  ON x.session_digest=l.practice_session_digest WHERE l.identity_session_id=NEW.id FOR UPDATE OF x;
 IF p.session_id IS NULL OR p.revoked_at IS NOT NULL OR p.expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
 -- A practice-session revocation needs its audit event in the tenant chain (0765 require_audit). It is
 -- sealed here in the session's own tenant: as system work when nobody is bound (phone sign-out, a
 -- replacing redeem, emergency invalidation), or under the bound owner (sign out everywhere, removal).
 INSERT INTO control_plane.lp11_operative_site_scope VALUES(pg_current_xact_id(),event,p.tenant_id,p.session_id,p.membership_id);
 PERFORM set_config('app.tenant_id',p.tenant_id::text,true);
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id',event,'version','audit.v1',
  'actorRef','membership:'||p.membership_id::text,'eventType','contractor.practice_session.revoked',
  'subjectType','practice-session','subjectRef',p.session_id::text,
  'payload',jsonb_build_object('references',jsonb_build_object('identitySession',NEW.id::text,'cause','operative_identity_session_ended'),
   'classifications',jsonb_build_object('action','security')))),'lower_trust');
 UPDATE control_plane.contractor_practice_session x SET revoked_at=clock_timestamp() WHERE x.session_id=p.session_id;
 PERFORM set_config('app.tenant_id',coalesce(caller_tenant,''),true);
 RETURN NULL;
END $$;
ALTER FUNCTION identity.operative_site_session_end() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_site_session_end() FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure,jobguard_worker;
CREATE TRIGGER operative_site_session_end AFTER UPDATE OF revoked_at ON identity.session
 FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION identity.operative_site_session_end();

COMMIT;
