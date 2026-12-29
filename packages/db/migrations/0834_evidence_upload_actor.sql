BEGIN;

ALTER TABLE app.evidence_upload
  ADD COLUMN starter_membership_id uuid,
  ADD CONSTRAINT evidence_upload_starter_fk FOREIGN KEY (tenant_id, starter_membership_id)
    REFERENCES app.membership (tenant_id, id);

CREATE POLICY upload_starter_insert ON app.evidence_upload AS RESTRICTIVE FOR INSERT TO jobguard_runtime
  WITH CHECK (starter_membership_id IS NULL OR starter_membership_id = app.current_actor());
CREATE POLICY upload_starter_update ON app.evidence_upload AS RESTRICTIVE FOR UPDATE TO jobguard_runtime
  USING (starter_membership_id IS NULL OR starter_membership_id = app.current_actor());

CREATE POLICY upload_starter ON app.synthetic_evidence_chunk AS RESTRICTIVE FOR ALL TO jobguard_runtime
  USING (EXISTS (SELECT 1 FROM app.evidence_upload u
    WHERE u.tenant_id = synthetic_evidence_chunk.tenant_id AND u.id = synthetic_evidence_chunk.upload_id
      AND u.starter_membership_id = app.current_actor()));

CREATE OR REPLACE FUNCTION app.verify_evidence_upload(p_tenant uuid,p_upload uuid,p_version text,p_type text,p_bytes bytea)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE u app.evidence_upload; actor uuid; verified timestamptz;
BEGIN
 actor:=app.current_actor();
 IF p_tenant IS DISTINCT FROM app.current_tenant() THEN
  RAISE EXCEPTION 'EVIDENCE_NOT_AUTHORIZED' USING ERRCODE='42501'; END IF;
 SELECT * INTO u FROM app.evidence_upload WHERE (tenant_id,id)=(p_tenant,p_upload) FOR UPDATE;
 verified:=clock_timestamp();
 IF NOT EXISTS(SELECT 1 FROM app.membership m
  JOIN app.job j ON j.tenant_id=m.tenant_id AND j.id=u.job_id
  WHERE (m.tenant_id,m.id)=(p_tenant,actor) AND m.revoked_at IS NULL
   AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
   AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation x WHERE (x.tenant_id,x.membership_id)=(m.tenant_id,m.id))) THEN
  RAISE EXCEPTION 'EVIDENCE_NOT_AUTHORIZED' USING ERRCODE='42501'; END IF;
 IF u.id IS NULL OR (u.starter_membership_id IS NOT NULL AND u.starter_membership_id IS DISTINCT FROM actor)
  OR u.state<>'quarantined' OR u.expires_at<=verified OR u.object_version_id IS DISTINCT FROM p_version
  OR p_version IS NULL OR p_version='' OR p_type IS DISTINCT FROM u.expected_content_type OR p_bytes IS NULL
  OR octet_length(p_bytes)=0 OR octet_length(p_bytes)>u.maximum_bytes
  OR encode(sha256(p_bytes),'hex') IS DISTINCT FROM u.expected_sha256
  OR u.object_key IS DISTINCT FROM 'tenants/'||p_tenant::text||'/uploads/'||p_upload::text||'/original' THEN
  RAISE EXCEPTION 'EVIDENCE_NOT_AUTHORIZED' USING ERRCODE='42501'; END IF;
 UPDATE app.evidence_upload SET state='verified',server_verified_at=verified,verified_byte_length=octet_length(p_bytes),rejection_code=NULL WHERE (tenant_id,id)=(p_tenant,p_upload);
 RETURN verified;
END $$;

COMMIT;
