-- EP-C4 follow-up (#1204 desktop round 1 LATER P2). A code-only operative (0797) has a membership and a locator
-- but no email, so it can never sign in through SSO and link a subject. The SSO-required switch refused
-- SSO_REQUIRED_UNLINKED_MEMBERS for as long as any operative existed, and the remediation list (which joins on
-- email) omitted them, so the total and the list disagreed and the owner had nothing to fix. Turning SSO-required
-- on already revokes every open operative code and code session and blocks new ones (0797/0806
-- operative_codes_on_sso), so operatives are now left out of the unlinked population in all three places that
-- count it: identity.sso_required_command (0749 body), identity.sso_required_view and identity.sso_required_detail
-- (0143 bodies). Same signatures, owners and ACLs; nothing else changes.
BEGIN;

CREATE OR REPLACE FUNCTION identity.sso_required_command(s char(64),p jsonb) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid; actor uuid; c uuid; scope jsonb; candidate uuid; BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'SSO_ROUTE_BLOCKED' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text,54));
 actor:=identity.sso_require_admin(s,t);
 IF (p->>'required') IS DISTINCT FROM 'false' THEN IF NOT (app.mon8_sso_feature_decision(actor)->>'executable')::boolean THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF; END IF;
 IF (p->>'version') IS DISTINCT FROM 'sso-required-command.v1' OR (p->>'requested_tenant_id') IS DISTINCT FROM t::text
  OR jsonb_typeof(p->'required') IS DISTINCT FROM 'boolean' OR jsonb_typeof(p->'expectedRevision') IS DISTINCT FROM 'number'
  OR (p->>'expectedRevision') !~ '^[0-9]+$' OR length(coalesce(p->>'reason','')) NOT BETWEEN 20 AND 500
  OR (p-ARRAY['version','requested_tenant_id','required','expectedRevision','reason'])<>'{}'::jsonb
 THEN RAISE EXCEPTION 'INVALID_SSO_REQUIRED_INPUT' USING ERRCODE='22023'; END IF;
 IF (p->>'required')::boolean THEN
  SELECT co.id INTO candidate FROM identity.sso_connection co WHERE co.tenant_id=t
   AND EXISTS(SELECT 1 FROM identity.verified_domain d WHERE d.tenant_id=t AND d.connection_id=co.id)
   AND EXISTS(SELECT 1 FROM (SELECT DISTINCT ON(g.idp_group) g.enabled FROM identity.idp_group_role_mapping g WHERE g.tenant_id=t AND g.connection_id=co.id ORDER BY g.idp_group,g.revision DESC) latest WHERE latest.enabled)
   ORDER BY co.created_at,co.id LIMIT 1;
  IF candidate IS NULL THEN RAISE EXCEPTION 'SSO_REQUIRED_NO_CONNECTION' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT identity.sso_session_scope(se.id) INTO scope FROM identity.session se WHERE se.token_digest=s;
 IF scope IS NULL OR (scope->>'revoked')='true' OR (scope->>'tenantId') IS DISTINCT FROM t::text OR (scope->>'membershipId') IS DISTINCT FROM actor::text
 THEN RAISE EXCEPTION 'SSO_REQUIRED_NEEDS_SSO_SESSION' USING ERRCODE='42501'; END IF;
 c:=(scope->>'connectionId')::uuid;
 IF c IS NULL THEN RAISE EXCEPTION 'SSO_REQUIRED_NEEDS_SSO_SESSION' USING ERRCODE='42501'; END IF;
 IF (p->>'required')::boolean THEN
  -- The connection supporting this revision is the administrator's live binding, never caller input.
  IF NOT EXISTS(SELECT 1 FROM identity.verified_domain d WHERE d.tenant_id=t AND d.connection_id=c)
   OR NOT EXISTS(SELECT 1 FROM (SELECT DISTINCT ON(g.idp_group) g.enabled FROM identity.idp_group_role_mapping g WHERE g.tenant_id=t AND g.connection_id=c ORDER BY g.idp_group,g.revision DESC) latest WHERE latest.enabled)
  THEN RAISE EXCEPTION 'SSO_REQUIRED_NO_CONNECTION' USING ERRCODE='42501'; END IF;
  IF EXISTS(SELECT 1 FROM identity.membership_locator l JOIN app.membership m
    ON(m.tenant_id,m.id,m.identity_user_id)=(l.tenant_id,l.membership_id,l.user_id)
    WHERE l.tenant_id=t AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
    AND NOT EXISTS(SELECT 1 FROM identity.sso_subject sub WHERE sub.tenant_id=t AND sub.user_id=l.user_id AND sub.membership_id=l.membership_id)
    -- 0813: a code-only operative has no email and can never link; turning SSO on revokes its codes (0797).
    AND NOT EXISTS(SELECT 1 FROM identity.code_only_user co WHERE (co.tenant_id,co.membership_id)=(l.tenant_id,l.membership_id)))
  THEN RAISE EXCEPTION 'SSO_REQUIRED_UNLINKED_MEMBERS' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN identity.sso_required_append(t,c,actor,'admin',(p->>'required')::boolean,p->>'reason',(p->>'expectedRevision')::integer);
END $$;

CREATE OR REPLACE FUNCTION identity.sso_required_view(s char(64),t uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE event identity.sso_required_event; unlinked integer; c uuid; BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'SSO_ROUTE_BLOCKED' USING ERRCODE='42501'; END IF;
 PERFORM identity.sso_require_admin(s,t);
 SELECT t,(array_agg(e.event_id))[1],coalesce(max(e.revision),0),coalesce(bool_or(e.required),true),
  (array_agg(e.connection_id))[1],NULL::uuid,(array_agg(e.actor_kind))[1],NULL::text,NULL::timestamptz
  INTO event FROM identity.sso_required_state(t) e;
 SELECT count(*)::integer INTO unlinked FROM identity.membership_locator l JOIN app.membership m
  ON(m.tenant_id,m.id,m.identity_user_id)=(l.tenant_id,l.membership_id,l.user_id)
  WHERE l.tenant_id=t AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM identity.sso_subject sub WHERE sub.tenant_id=t AND sub.user_id=l.user_id AND sub.membership_id=l.membership_id)
  -- 0813: a code-only operative has no email and can never link; turning SSO on revokes its codes (0797).
  AND NOT EXISTS(SELECT 1 FROM identity.code_only_user co WHERE (co.tenant_id,co.membership_id)=(l.tenant_id,l.membership_id));
 SELECT co.id INTO c FROM identity.sso_connection co WHERE co.tenant_id=t ORDER BY co.created_at,co.id LIMIT 1;
 RETURN jsonb_build_object('auditConnectionId',coalesce(event.connection_id,c),'version','sso-required-state.v1','environment','synthetic_demo','tenantId',t,'required',coalesce(event.required,false),'revision',coalesce(event.revision,0),'unlinkedMembers',unlinked);
END $$;

CREATE OR REPLACE FUNCTION identity.sso_required_detail(s char(64),t uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE state record; total integer; members jsonb; invitations jsonb; BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'SSO_ROUTE_BLOCKED' USING ERRCODE='42501'; END IF;
 PERFORM identity.sso_require_admin(s,t);
 SELECT * INTO state FROM identity.sso_required_state(t);
 SELECT count(*)::integer INTO total FROM identity.membership_locator l JOIN app.membership m
  ON(m.tenant_id,m.id,m.identity_user_id)=(l.tenant_id,l.membership_id,l.user_id)
  WHERE l.tenant_id=t AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM identity.sso_subject sub WHERE sub.tenant_id=t AND sub.user_id=l.user_id AND sub.membership_id=l.membership_id)
  -- 0813: a code-only operative has no email and can never link; turning SSO on revokes its codes (0797).
  AND NOT EXISTS(SELECT 1 FROM identity.code_only_user co WHERE (co.tenant_id,co.membership_id)=(l.tenant_id,l.membership_id));
 SELECT coalesce(jsonb_agg(jsonb_build_object('membershipId',r.membership_id,'email',r.email,'role',r.role,'kind',r.kind) ORDER BY r.email,r.membership_id),'[]'::jsonb)
 INTO members FROM (
  SELECT l.membership_id,e.email,m.role,(CASE WHEN EXISTS(SELECT 1 FROM identity.sso_subject sub WHERE sub.tenant_id=t AND sub.user_id=l.user_id)
   THEN 'linked_to_earlier_membership' ELSE 'never_linked' END) kind
  FROM identity.membership_locator l JOIN app.membership m ON(m.tenant_id,m.id,m.identity_user_id)=(l.tenant_id,l.membership_id,l.user_id)
  JOIN identity.user_email e ON e.user_id=l.user_id
  WHERE l.tenant_id=t AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM identity.sso_subject sub WHERE sub.tenant_id=t AND sub.user_id=l.user_id AND sub.membership_id=l.membership_id)
  -- 0813: a code-only operative has no email and can never link; turning SSO on revokes its codes (0797).
  AND NOT EXISTS(SELECT 1 FROM identity.code_only_user co WHERE (co.tenant_id,co.membership_id)=(l.tenant_id,l.membership_id))
  ORDER BY e.email,l.membership_id LIMIT 200
 ) r;
 SELECT coalesce(jsonb_agg(jsonb_build_object('invitationId',r.id,'email',r.email,'role',r.role,
  'expiresAt',to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY r.email,r.id),'[]'::jsonb)
 INTO invitations FROM (SELECT i.id,i.email,i.role,i.expires_at FROM identity.invitation i
  WHERE i.tenant_id=t AND i.accepted_at IS NULL AND i.expires_at>clock_timestamp() ORDER BY i.email,i.id LIMIT 200) r;
 RETURN jsonb_build_object('version','sso-required-detail.v1','environment','synthetic_demo','tenantId',t,
  'required',coalesce(state.required,true),'revision',coalesce(state.revision,0),
  'emergencyWindow',(CASE WHEN state.actor_kind='emergency' THEN jsonb_build_object(
   'openedAt',to_char(state.window_opened_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   'closesAt',to_char(state.window_closes_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   'windowMinutes',state.window_minutes,'open',coalesce(state.window_open,false)) ELSE NULL END),
  'unlinked',jsonb_build_object('total',total,'truncated',total>200,'members',members),'pendingInvitations',invitations);
END $$;

COMMIT;
