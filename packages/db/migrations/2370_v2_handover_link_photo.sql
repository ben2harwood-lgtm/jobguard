-- HO-PHOTOS. The customer's handover link shows the photos the builder chose for that version.
-- One definer returns one photo's bytes, only when the photo is listed in the released version's
-- own "Photos" section, by id and sha256, and the stored original still hashes to that sha256 and
-- has not been invalidated. Same scope as 2296's link functions: the link opens a one-transaction
-- scope for its own job, and these read policies admit that job only. Reads only.
-- v2-after: 2296_v2_handover_release
BEGIN;

DO $v2$
BEGIN
  -- The database name first, on its own: a database without app.job never reaches the policy lookup.
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  IF to_regclass('app.job') IS NULL OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_handover_release') IS NULL THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  -- The link function runs as the table owner. These policies let it read only the scoped job's photos.
  DROP POLICY IF EXISTS v2_handover_link_photo_read ON app.evidence_object;
  CREATE POLICY v2_handover_link_photo_read ON app.evidence_object FOR SELECT TO jobguard_migration
    USING (app.v2_handover_link_scoped(tenant_id, job_id));
  DROP POLICY IF EXISTS v2_handover_link_photo_read ON app.synthetic_evidence_original;
  CREATE POLICY v2_handover_link_photo_read ON app.synthetic_evidence_original FOR SELECT TO jobguard_migration
    USING (app.v2_handover_link_scoped(tenant_id, job_id));
  DROP POLICY IF EXISTS v2_handover_link_photo_read ON app.evidence_invalidation;
  CREATE POLICY v2_handover_link_photo_read ON app.evidence_invalidation FOR SELECT TO jobguard_migration
    USING (EXISTS (SELECT FROM app.evidence_object e
      WHERE (e.tenant_id, e.id) = (evidence_invalidation.tenant_id, evidence_invalidation.evidence_id)
        AND app.v2_handover_link_scoped(e.tenant_id, e.job_id)));

  -- One photo of the released version, or no row. An unknown, expired or other job's link, a photo
  -- not in that version, a changed or invalidated original: all give no row (one refusal outside).
  -- A superseded link still shows its own version's photos, as it still shows its own text.
  CREATE OR REPLACE FUNCTION app.v2_handover_link_photo(h text, p uuid)
    RETURNS TABLE (content_type text, bytes bytea)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  DECLARE r app.v2_handover_release; listed text;
  BEGIN
    r := app.v2_handover_link_scope_open(h);
    IF r.id IS NULL THEN RETURN; END IF;
    SELECT photo->>'sha256' INTO listed
    FROM app.v2_handover_version v
      CROSS JOIN LATERAL jsonb_array_elements(v.content->'sections') section
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(section->'photos', '[]'::jsonb)) photo
    WHERE (v.tenant_id, v.job_id, v.version) = (r.tenant_id, r.job_id, r.version)
      AND section->>'key' = 'photos' AND photo->>'id' = p::text
    LIMIT 1;
    IF listed IS NOT NULL AND listed ~ '^[0-9a-f]{64}$' THEN
      RETURN QUERY
        SELECT o.content_type::text, o.bytes
        FROM app.evidence_object e
        JOIN app.synthetic_evidence_original o ON (o.tenant_id, o.upload_id, o.job_id) = (e.tenant_id, e.upload_id, e.job_id)
        WHERE (e.tenant_id, e.job_id, e.id) = (r.tenant_id, r.job_id, p) AND e.kind = 'original'
          AND e.sha256 = listed AND e.server_verified_at IS NOT NULL
          AND e.evidence_type IN ('site_photo', 'completion_photo', 'snag_photo', 'variation_photo')
          AND o.content_type IN ('image/png', 'image/jpeg', 'image/webp')
          AND encode(sha256(o.bytes), 'hex') = listed
          AND NOT EXISTS (SELECT FROM app.evidence_invalidation i WHERE (i.tenant_id, i.evidence_id) = (e.tenant_id, e.id))
        LIMIT 1;
    END IF;
    DELETE FROM control_plane.v2_handover_link_scope WHERE transaction_id = pg_current_xact_id_if_assigned();
  END $f$;
  ALTER FUNCTION app.v2_handover_link_photo(text, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_handover_link_photo(text, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_handover_link_photo(text, uuid) TO jobguard_runtime;
END
$v2$;
COMMIT;
