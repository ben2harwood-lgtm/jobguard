-- DB-E14: a firm-wide owner may read the extras work list. Only app.cr_read_scope is replaced (0786); same signature, owner,
-- search path and ACL. The owner is admitted exactly as finance already is: the session's own membership role, plus its own
-- current, unrevoked tenant-wide grant. The scope routine writes nothing and still names the role it resolved; the reader's
-- role matrix (packages/core/src/extra-commercial-reads.ts) gives the owner the work list and refuses the other three reads.
-- feeReader stays finance only. The permission matrix (app.contractor_allowed, app.contractor_role_permits) does not change,
-- so the owner gains no job.read, extra.price, extra.approve or dashboard.read permission.
-- It also asks for unresolved duplicates only on jobs that have an extra. The answers are the same (every group member joins
-- app.extra_origin); with 2,000 orders the old body spent several seconds asking about jobs that have none.
-- Forward fix only: to withdraw the read, replace this body with the 0786 body in a later migration. No row is written.
BEGIN;

CREATE OR REPLACE FUNCTION app.cr_read_scope(p_session uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid; a uuid; r text; jobs jsonb;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'MODE_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF pg_input_is_valid(current_setting('app.tenant_id',true),'uuid') IS NOT TRUE OR p_session IS NULL THEN
  RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 t:=nullif(current_setting('app.tenant_id',true),'')::uuid;
 IF t IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 -- The effective member of the persisted session, read again after the lock wait; never a caller-supplied actor.
 SELECT m.id,m.role INTO a,r FROM app.contractor_session(p_session) x
  JOIN app.membership m ON(m.tenant_id,m.id,m.identity_user_id)=(x.tenant_id,x.membership_id,x.identity_user_id)
  WHERE x.tenant_id=t AND m.revoked_at IS NULL AND(m.expires_at IS NULL OR m.expires_at>clock_timestamp())
   AND coalesce(app.contractor_member_active(m.id),false);
 IF a IS NULL OR r IS NULL OR r NOT IN('supervisor','surveyor','commercial_manager','finance','owner') THEN
  RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 -- Retained-read availability, as the billing reader applies it; the role and job checks below still decide disclosure.
 PERFORM app.mon8_feature_decision(a,'approval_chains','retained_read');
 -- Owner and finance read firm-wide, each only through its own current tenant-wide grant.
 IF r IN('finance','owner') THEN
  IF NOT EXISTS(SELECT 1 FROM app.role_grant g WHERE(g.tenant_id,g.membership_id)=(t,a) AND g.role=r AND g.scope_kind='tenant' AND g.scope_id=t
   AND NOT EXISTS(SELECT 1 FROM app.role_grant_revocation v WHERE(v.tenant_id,v.grant_id)=(t,g.id))) THEN
   RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 END IF;
 -- Finance and owner (tenant grant checked above) cover every synthetic contractor work-order job; any other role needs a covering job grant.
 SELECT jsonb_agg(jsonb_build_object('jobId',j.id,'teamId',app.contractor_job_team(j.id),
   -- Every group member needs an extra_origin row, so a job without one has no groups; asking for each of thousands of jobs took seconds.
   'duplicateGroups',CASE WHEN EXISTS(SELECT 1 FROM app.extra_origin o WHERE o.tenant_id=t AND o.job_id=j.id)
    THEN coalesce((SELECT jsonb_agg(jsonb_build_object('groupId',u.group_id,'extras',u.extras) ORDER BY u.group_id) FROM app.extra_duplicate_unresolved(t,j.id) u),'[]'::jsonb)
    ELSE '[]'::jsonb END) ORDER BY j.id) INTO jobs
  FROM app.job j JOIN app.job_commercial_track c ON(c.tenant_id,c.job_id)=(j.tenant_id,j.id)
  WHERE j.tenant_id=t AND j.provenance='work_order' AND c.job_track='contractor' AND c.environment='synthetic_demo'
   AND (r IN('finance','owner') OR app.xa_covers(a,ARRAY[r],j.id,'job.read') IS NOT NULL);
 RETURN jsonb_build_object('version','extra-commercial-read-scope.v1','membershipId',a,'role',r,'feeReader',r='finance','jobs',coalesce(jobs,'[]'::jsonb));
END $$;

COMMIT;
