-- CL-04 (pre-pilot hardening, RED auth; V2 database only): a customer's sign-out was refused whenever the link
-- itself was not current (main's customer_portal_current: the issuing builder left, a newer quote, the firm's practice
-- session ended), so the server never revoked the session. The browser cookie is cleared either way, but a kept
-- cookie worked again for the rest of its hour once the link was current again (for example the builder restored).
--
-- identity.customer_portal_use is redefined with 2103's V2 body plus one block, just before the link check: a
-- sign-out on the customer's own live session revokes it and audits signed_out, whatever the link's state. Read and
-- redeem still need a current link, unchanged. Same gate as 2103 (the V2 administrator pass only); CREATE OR REPLACE
-- keeps main's owner, SECURITY DEFINER, search_path and grants. Main's databases: a no-op.
-- Parity: tools/v2/test/main-routines.mjs (signoutBlock); tests "CL-04" in tools/v2/seed.integration.test.mjs.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR to_regclass('app.v2_customer_link_issuer') IS NULL THEN
    RETURN;
  END IF;

  -- identity.customer_portal_use: 2103's body, with the CL-04 sign-out block before the link check.
CREATE OR REPLACE FUNCTION identity.customer_portal_use(t uuid,j uuid,c uuid,digest text,session_digest text,operation text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g app.customer_portal_grant; s app.customer_portal_session; ts timestamptz; sid uuid:=gen_random_uuid(); opened boolean;
BEGIN
 IF (current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid)) OR operation NOT IN('redeem','resolve','signout') OR operation IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 PERFORM set_config('app.tenant_id',t::text,true);
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,387));
 opened:=app.lp11_open_customer_scope(t,j,c,digest,operation,sid);
 IF operation='redeem' THEN
  SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest FOR UPDATE;
 ELSE
  SELECT * INTO s FROM app.customer_portal_session WHERE tenant_id=t AND job_id=j AND customer_id=c AND token_digest=digest FOR UPDATE;
  SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=t AND id=s.grant_id FOR UPDATE;
 END IF;
 IF g.id IS NOT NULL THEN PERFORM app.lp11_customer_sponsor(g.id,g.issuer_membership_id); END IF;
 PERFORM 1 FROM app.job WHERE tenant_id=t AND id=j FOR SHARE;
 -- Lock current party before the final authority/clock check; stale authority never survives a wait.
 PERFORM 1 FROM app.job_party_current WHERE tenant_id=t AND job_id=j FOR SHARE;
 PERFORM 1 FROM app.quote_draft WHERE tenant_id=t AND job_id=j FOR SHARE;
 IF g.quote_document_id IS NOT NULL THEN
  -- Fence a blank-firm reset through commit; recheck expiry/revocation below.
  PERFORM 1 FROM control_plane.practice_session p JOIN app.job own_job ON own_job.practice_session_digest=p.token_digest
   WHERE own_job.tenant_id=t AND own_job.id=j FOR SHARE OF p;
 END IF;
 ts:=clock_timestamp();
 -- CL-04 (V2 only): signing out needs only the customer's own live session, never a current link, so a kept cookie
 -- can't work again when the link's issuer, quote or practice session comes back.
 IF operation='signout' AND s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>ts THEN
  UPDATE app.customer_portal_session SET revoked_at=ts WHERE tenant_id=t AND id=s.id;
  PERFORM app.customer_portal_audit(t,s.id,'signed_out');
  IF opened THEN PERFORM app.lp11_close_customer_scope(); END IF;
  RETURN jsonb_build_object('version','customer-session.v1','jobId',j,'customerId',c,'companyId',g.company_id);
 END IF;
 IF g.id IS NULL OR NOT app.customer_portal_current(g) THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 IF operation='redeem' THEN
  IF g.consumed_at IS NOT NULL OR g.expires_at<=ts OR session_digest IS NULL OR session_digest !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
  UPDATE app.customer_portal_grant SET consumed_at=ts WHERE tenant_id=t AND id=g.id;
  INSERT INTO app.customer_portal_session(tenant_id,id,job_id,customer_id,grant_id,token_digest,issued_at,expires_at) VALUES(t,sid,j,c,g.id,session_digest,ts,ts+interval '1 hour');
  PERFORM app.customer_portal_audit(t,sid,'signed_in');
 ELSIF s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at<=ts THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501';
 ELSIF operation='signout' THEN
  UPDATE app.customer_portal_session SET revoked_at=ts WHERE tenant_id=t AND id=s.id;
  PERFORM app.customer_portal_audit(t,s.id,'signed_out');
 END IF;
 IF opened THEN PERFORM app.lp11_close_customer_scope(); END IF;
 RETURN jsonb_build_object('version','customer-session.v1','jobId',j,'customerId',c,'companyId',g.company_id);
END $$;
END
$v2$;
COMMIT;
