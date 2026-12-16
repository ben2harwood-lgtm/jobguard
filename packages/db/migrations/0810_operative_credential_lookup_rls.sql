-- EP-C4 P2-2 (rule-29 pre-review of #1204, defence in depth). identity.code_only_user and identity.operative_session
-- were granted SELECT to jobguard_session_lookup with row security off, so that role could read every company's
-- code-only operatives and every operative session. Its only readers are its own two definers, and each already
-- sets the 0765 identity scope before it reads:
--   identity.current_memberships(u) sets the tenant of each membership link, then reads code_only_user for that tenant;
--   identity.lp11_sso_session_memberships(u,s) sets session s (when it belongs to u), then reads operative_session s.
-- Row security is now ON (not FORCE: the owner jobguard_migration and its definers are unchanged), with the same
-- lp11_credential_lookup policies 0765 gives the other credential tables. No routine, grant or owner changes.
BEGIN;

ALTER TABLE identity.code_only_user ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.operative_session ENABLE ROW LEVEL SECURITY;

CREATE POLICY lp11_credential_lookup ON identity.code_only_user FOR SELECT TO jobguard_session_lookup
 USING (tenant_id=coalesce((app.lp11_identity_scope()).tenant_id,app.lp11_policy_tenant()));
CREATE POLICY lp11_credential_lookup ON identity.operative_session FOR SELECT TO jobguard_session_lookup
 USING (session_id=(app.lp11_identity_scope()).session_id);

COMMIT;
