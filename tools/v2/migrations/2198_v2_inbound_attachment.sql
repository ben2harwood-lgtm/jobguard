-- V2-only migration: installed after 2184 by the checked local bootstrap.
-- K6B: one forwarded merchant file per inbound item. The bytes are kept encrypted by the V2 file store;
-- this row records what was checked and where the sealed object is. A refused file keeps no object.
BEGIN;
DO $$ BEGIN
 IF current_database() <> 'jobguard_v2_local' THEN
  RAISE EXCEPTION 'V2 inbound attachments require the dedicated rehearsal database';
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS app.v2_inbound_attachment (
 tenant_id uuid NOT NULL, firm_key text NOT NULL, id uuid NOT NULL, item_id uuid NOT NULL,
 name varchar(200) NOT NULL CHECK (btrim(name) <> ''),
 declared_type varchar(100) NOT NULL,
 byte_length integer NOT NULL CHECK (byte_length >= 0),
 sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 check_result text NOT NULL CHECK (check_result IN ('kept','refused')),
 refusal_reason varchar(200),
 media_type text CHECK (media_type IN ('application/pdf','image/jpeg','image/png','image/webp')),
 page_count integer CHECK (page_count > 0),
 object_key varchar(200), object_version varchar(80), wrapped_key text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, item_id),
 FOREIGN KEY (tenant_id, item_id) REFERENCES app.v2_inbound_item (tenant_id, id),
 -- A kept file has its checked type, page count and sealed object; a refused one has only its reason.
 CHECK ((check_result = 'kept') = (media_type IS NOT NULL AND page_count IS NOT NULL AND object_key IS NOT NULL
   AND object_version IS NOT NULL AND wrapped_key IS NOT NULL AND refusal_reason IS NULL)),
 CHECK ((check_result = 'refused') = (refusal_reason IS NOT NULL AND media_type IS NULL AND object_key IS NULL
   AND object_version IS NULL AND wrapped_key IS NULL)),
 CHECK (check_result = 'refused' OR byte_length BETWEEN 1 AND 10485760),
 CHECK (object_version IS NULL OR object_version ~ '^v2-fs-[a-f0-9]{64}$'),
 CHECK (wrapped_key IS NULL OR wrapped_key ~ '^v1:[A-Za-z0-9+/=]+$')
);
ALTER TABLE app.v2_inbound_attachment OWNER TO jobguard_migration;
ALTER TABLE app.v2_inbound_attachment ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.v2_inbound_attachment FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_policy WHERE polrelid='app.v2_inbound_attachment'::regclass AND polname='v2_firm') THEN
  CREATE POLICY v2_firm ON app.v2_inbound_attachment TO jobguard_runtime USING (
   tenant_id=app.current_tenant() AND firm_key=app.current_firm_profile_key()
   AND (app.current_firm_profile_key() LIKE 'practice:%')) WITH CHECK (
   tenant_id=app.current_tenant() AND firm_key=app.current_firm_profile_key()
   AND (app.current_firm_profile_key() LIKE 'practice:%'));
 END IF;
 -- FL: the attachment reaches its firm through its inbox item, which carries 2184's firm and job locks.
 IF NOT EXISTS(SELECT FROM pg_policy WHERE polrelid='app.v2_inbound_attachment'::regclass AND polname='v2_practice_firm') THEN
  CREATE POLICY v2_practice_firm ON app.v2_inbound_attachment AS RESTRICTIVE FOR ALL TO jobguard_runtime
   USING (EXISTS (SELECT FROM app.v2_inbound_item i WHERE i.tenant_id = v2_inbound_attachment.tenant_id AND i.id = v2_inbound_attachment.item_id));
 END IF;
END $$;
REVOKE ALL ON app.v2_inbound_attachment FROM PUBLIC;
GRANT SELECT, INSERT ON app.v2_inbound_attachment TO jobguard_runtime;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON app.v2_inbound_attachment FROM jobguard_runtime;
-- FL (K6B): a forwarded file becomes a supplier document, its first version, an empty proposal and the builder's
-- typed figures. Those five job-bound tables were waiting in FL-5; they take 2047's direct job join here, so a
-- second practice firm sharing the tenant can't read another firm's supplier documents. FL-5 keeps the rest.
DO $$ DECLARE relation regclass; BEGIN
 FOREACH relation IN ARRAY ARRAY['app.supplier_document','app.supplier_document_version','app.supplier_document_intake',
   'app.supplier_fact_proposal','app.supplier_fact_revision']::regclass[] LOOP
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = relation AND polname = 'v2_practice_firm') THEN
   EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
     USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))', relation, relation, relation);
  END IF;
 END LOOP;
END $$;
DROP TRIGGER IF EXISTS v2_inbound_attachment_immutable ON app.v2_inbound_attachment;
CREATE TRIGGER v2_inbound_attachment_immutable BEFORE UPDATE OR DELETE ON app.v2_inbound_attachment
 FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_authorization_record();
COMMIT;
