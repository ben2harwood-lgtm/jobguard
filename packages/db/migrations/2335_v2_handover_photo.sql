-- HO-01. Only the V2 rehearsal database, after the closed bootstrap list (2296).
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_handover_release') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- Owner reads only during the link lookup. The scope left open for receipt audit cannot read photos.
  CREATE OR REPLACE FUNCTION app.v2_handover_photo_scoped(t uuid, j uuid) RETURNS boolean
    LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $f$
    SELECT EXISTS (SELECT FROM control_plane.v2_handover_link_scope s
      WHERE s.transaction_id = pg_current_xact_id_if_assigned() AND NOT s.acknowledged
        AND (s.tenant_id, s.job_id) = (t, j))
  $f$;
  REVOKE ALL ON FUNCTION app.v2_handover_photo_scoped(uuid, uuid) FROM PUBLIC;

  DROP POLICY IF EXISTS v2_handover_photo_read ON app.evidence_object;
  CREATE POLICY v2_handover_photo_read ON app.evidence_object FOR SELECT TO jobguard_migration
    USING (app.v2_handover_photo_scoped(tenant_id, job_id));
  DROP POLICY IF EXISTS v2_handover_photo_read ON app.synthetic_evidence_original;
  CREATE POLICY v2_handover_photo_read ON app.synthetic_evidence_original FOR SELECT TO jobguard_migration
    USING (app.v2_handover_photo_scoped(tenant_id, job_id));
  DROP POLICY IF EXISTS v2_handover_photo_read ON app.evidence_invalidation;
  CREATE POLICY v2_handover_photo_read ON app.evidence_invalidation FOR SELECT TO jobguard_migration
    USING (EXISTS (SELECT FROM app.evidence_object e
      WHERE (e.tenant_id, e.id) = (evidence_invalidation.tenant_id, evidence_invalidation.evidence_id)
        AND app.v2_handover_photo_scoped(e.tenant_id, e.job_id)));

  CREATE OR REPLACE FUNCTION app.v2_handover_link_photo(h text, pos integer)
    RETURNS TABLE(content_type text, bytes bytea, digest text, size_bytes integer, snag_version text, snag_key text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  DECLARE r app.v2_handover_release;
  BEGIN
    IF pos IS NULL OR pos NOT BETWEEN 1 AND 200 THEN RETURN; END IF;
    r := app.v2_handover_link_scope_open(h);
    IF r.id IS NULL THEN RETURN; END IF;

    RETURN QUERY
      SELECT e.content_type::text, o.bytes, e.sha256::text, e.byte_length::integer,
        CASE WHEN o.bytes IS NULL THEN e.object_version_id::text END,
        CASE WHEN o.bytes IS NULL THEN e.object_key::text END
      FROM app.v2_handover_version v
      CROSS JOIN LATERAL jsonb_array_elements(v.content->'sections') AS section(item)
      JOIN app.evidence_object e ON (e.tenant_id, e.job_id) = (v.tenant_id, v.job_id)
        AND e.id::text = (section.item->'photos'->(pos - 1)->>'id')
        AND e.sha256 = (section.item->'photos'->(pos - 1)->>'sha256')
      LEFT JOIN app.synthetic_evidence_original o
        ON (o.tenant_id, o.job_id, o.scope_item_id, o.upload_id, o.object_key, o.object_version_id, o.content_type)
         = (e.tenant_id, e.job_id, e.scope_item_id, e.upload_id, e.object_key, e.object_version_id, e.content_type)
      WHERE (v.tenant_id, v.job_id, v.version, v.content_hash) = (r.tenant_id, r.job_id, r.version, r.content_hash)
        AND section.item->>'key' = 'photos' AND e.kind = 'original' AND e.server_verified_at IS NOT NULL
        AND e.evidence_type IN ('site_photo', 'completion_photo', 'snag_photo', 'variation_photo')
        AND e.content_type IN ('image/png', 'image/jpeg', 'image/webp')
        AND ((o.environment = 'synthetic_demo' AND octet_length(o.bytes) = e.byte_length AND encode(sha256(o.bytes), 'hex') = e.sha256)
          OR (e.evidence_type = 'snag_photo' AND e.scope_item_id IS NULL AND e.content_type = 'image/png'
            AND e.object_version_id LIKE 'synthetic-snag-%'))
        AND NOT EXISTS (SELECT FROM app.evidence_invalidation i WHERE (i.tenant_id, i.evidence_id) = (e.tenant_id, e.id));
    PERFORM app.v2_handover_link_close();
  END $f$;
  REVOKE ALL ON FUNCTION app.v2_handover_link_photo(text, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_handover_link_photo(text, integer) TO jobguard_runtime;
END
$v2$;
COMMIT;
