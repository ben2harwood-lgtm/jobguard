-- V2-only migration: installed after 2184 by the checked local bootstrap.
-- F7 (Q125): a daywork sheet. One day's hours and materials on a live job. Each saved version is the next priced
-- revision of one extra (main's own variation path), and that revision's content hash is the sheet version's hash,
-- so the customer approves the exact sheet version through Q99's customer-authenticated extra approval.
-- created_by and actor_membership_id are c3's checked editor (the person's real-company membership), as K8's hire
-- revisions record it, so they carry no practice-tenant membership FK.
BEGIN;
DO $$ BEGIN
 IF current_database() <> 'jobguard_v2_local' THEN
  RAISE EXCEPTION 'V2 daywork sheets require the dedicated rehearsal database';
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS app.v2_daywork_sheet (
 tenant_id uuid NOT NULL, firm_key text NOT NULL CHECK (firm_key LIKE 'practice:%'), job_id uuid NOT NULL, id uuid NOT NULL,
 variation_id uuid NOT NULL, work_date date NOT NULL, created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, job_id, id), UNIQUE (tenant_id, variation_id),
 FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id),
 FOREIGN KEY (tenant_id, job_id, variation_id) REFERENCES app.variation (tenant_id, job_id, id)
);
CREATE TABLE IF NOT EXISTS app.v2_daywork_sheet_version (
 tenant_id uuid NOT NULL, firm_key text NOT NULL, job_id uuid NOT NULL, sheet_id uuid NOT NULL,
 version integer NOT NULL CHECK (version > 0), revision_id uuid NOT NULL,
 command_id uuid NOT NULL, request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
 work_date date NOT NULL,
 labour jsonb NOT NULL CHECK (jsonb_typeof(labour) = 'array' AND jsonb_array_length(labour) <= 30),
 materials jsonb NOT NULL CHECK (jsonb_typeof(materials) = 'array' AND jsonb_array_length(materials) <= 50),
 note varchar(500),
 labour_pence bigint NOT NULL CHECK (labour_pence >= 0), materials_pence bigint NOT NULL CHECK (materials_pence >= 0),
 total_pence bigint NOT NULL CHECK (total_pence BETWEEN 0 AND 1000000000000),
 content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
 actor_membership_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant_id, sheet_id, version), UNIQUE (tenant_id, revision_id), UNIQUE (tenant_id, command_id),
 CHECK (total_pence = labour_pence + materials_pence),
 CHECK (jsonb_array_length(labour) + jsonb_array_length(materials) > 0),
 FOREIGN KEY (tenant_id, job_id, sheet_id) REFERENCES app.v2_daywork_sheet (tenant_id, job_id, id),
 FOREIGN KEY (tenant_id, job_id, revision_id) REFERENCES app.variation_revision (tenant_id, job_id, id)
);
DO $$ DECLARE n text; BEGIN
 FOREACH n IN ARRAY ARRAY['v2_daywork_sheet','v2_daywork_sheet_version'] LOOP
  EXECUTE format('ALTER TABLE app.%I OWNER TO jobguard_migration', n);
  EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', n);
  EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', n);
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = ('app.'||n)::regclass AND polname = 'v2_firm') THEN
   EXECUTE format('CREATE POLICY v2_firm ON app.%I TO jobguard_runtime USING (
    tenant_id = app.current_tenant() AND firm_key = app.current_firm_profile_key()
    AND (app.current_firm_profile_key() LIKE ''practice:%%'')) WITH CHECK (
    tenant_id = app.current_tenant() AND firm_key = app.current_firm_profile_key()
    AND (app.current_firm_profile_key() LIKE ''practice:%%''))', n);
  END IF;
  -- FL: 2047's restrictive direct job join, as every job-bound V2 table has it.
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = ('app.'||n)::regclass AND polname = 'v2_practice_firm') THEN
   EXECUTE format('CREATE POLICY v2_practice_firm ON app.%I AS RESTRICTIVE FOR ALL TO jobguard_runtime
     USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (%I.tenant_id, %I.job_id)))', n, n, n);
  END IF;
  -- The customer reads the exact sheet version they approve, inside Q99's bound customer scope for this one job.
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = ('app.'||n)::regclass AND polname = 'v2_customer_read') THEN
   EXECUTE format('CREATE POLICY v2_customer_read ON app.%I FOR SELECT TO jobguard_migration
     USING (tenant_id = app.lp11_customer_tenant(''variation_job'', job_id))', n);
  END IF;
  EXECUTE format('REVOKE ALL ON app.%I FROM PUBLIC', n);
  EXECUTE format('GRANT SELECT, INSERT ON app.%I TO jobguard_runtime', n);
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON app.%I FROM jobguard_runtime', n);
  EXECUTE format('DROP TRIGGER IF EXISTS %I ON app.%I', n || '_immutable', n);
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON app.%I FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_authorization_record()',
   n || '_immutable', n);
 END LOOP;
END $$;
-- A sheet version must describe its own extra revision exactly: the next version of its own sheet, the same firm and
-- date, the extra's revision of the same number, priced at one "daywork sheet" of exactly the sheet's total, with the
-- sheet's hash; its line totals must add up; and a sheet whose extra was ever approved or rejected takes no new version. Runs as the
-- inserting role, so it reads only what that firm can see; returns at once outside the rehearsal database.
CREATE OR REPLACE FUNCTION app.v2_daywork_version_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE s app.v2_daywork_sheet; r app.variation_revision; v app.variation; latest integer;
BEGIN
 IF current_database() <> 'jobguard_v2_local' THEN RETURN NEW; END IF;
 SELECT * INTO s FROM app.v2_daywork_sheet x WHERE (x.tenant_id, x.job_id, x.id) = (NEW.tenant_id, NEW.job_id, NEW.sheet_id);
 SELECT * INTO v FROM app.variation x WHERE (x.tenant_id, x.job_id, x.id) = (s.tenant_id, s.job_id, s.variation_id) FOR UPDATE;
 SELECT * INTO r FROM app.variation_revision x WHERE (x.tenant_id, x.job_id, x.id) = (NEW.tenant_id, NEW.job_id, NEW.revision_id);
 SELECT max(x.version) INTO latest FROM app.v2_daywork_sheet_version x WHERE (x.tenant_id, x.sheet_id) = (NEW.tenant_id, NEW.sheet_id);
 IF s.id IS NULL OR v.id IS NULL OR r.id IS NULL
   OR NEW.firm_key IS DISTINCT FROM s.firm_key OR NEW.work_date IS DISTINCT FROM s.work_date
   OR NEW.version <> coalesce(latest, 0) + 1
   OR r.variation_id IS DISTINCT FROM s.variation_id OR r.revision <> NEW.version
   OR v.current_revision_id IS DISTINCT FROM r.id OR v.state <> 'priced'
   OR r.quantity_decimal::numeric <> 1 OR r.unit <> 'daywork sheet' OR r.unit_rate_pence <> NEW.total_pence
   OR r.signed_delta_pence <> NEW.total_pence OR r.content_hash <> NEW.content_hash
   OR NEW.labour_pence <> coalesce((SELECT sum((e->>'pence')::bigint) FROM jsonb_array_elements(NEW.labour) e), 0)
   OR NEW.materials_pence <> coalesce((SELECT sum((e->>'pence')::bigint) FROM jsonb_array_elements(NEW.materials) e), 0)
   OR EXISTS (SELECT FROM app.variation_approval a WHERE (a.tenant_id, a.job_id, a.variation_id) = (s.tenant_id, s.job_id, s.variation_id))
   OR EXISTS (SELECT FROM app.variation_rejection x WHERE (x.tenant_id, x.job_id, x.variation_id) = (s.tenant_id, s.job_id, s.variation_id))
 THEN
  RAISE EXCEPTION 'V2_DAYWORK_MISMATCH' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $fn$;
ALTER FUNCTION app.v2_daywork_version_check() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.v2_daywork_version_check() FROM PUBLIC, jobguard_runtime;
DROP TRIGGER IF EXISTS v2_daywork_version_check ON app.v2_daywork_sheet_version;
CREATE TRIGGER v2_daywork_version_check BEFORE INSERT ON app.v2_daywork_sheet_version
 FOR EACH ROW EXECUTE FUNCTION app.v2_daywork_version_check();
-- The extra belongs to its sheet. A revision of a sheet's extra must be one of the sheet's own versions, checked at
-- commit, so main's own revise can't re-price a sheet behind the customer's back. And only the customer approves a
-- sheet: a builder's own approval of a sheet's extra is refused. Both run as the inserting role: runtime sees its own
-- firm's sheets, and main's customer routine sees the one job's sheets through v2_customer_read, so its
-- customer_authenticated approval passes.
CREATE OR REPLACE FUNCTION app.v2_daywork_extra_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 IF current_database() <> 'jobguard_v2_local' THEN RETURN NULL; END IF;
 IF NOT EXISTS (SELECT FROM app.v2_daywork_sheet s WHERE (s.tenant_id, s.job_id, s.variation_id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id)) THEN
  RETURN NULL;
 END IF;
 IF TG_TABLE_NAME = 'variation_revision' THEN
  IF NOT EXISTS (SELECT FROM app.v2_daywork_sheet_version x WHERE (x.tenant_id, x.job_id, x.revision_id) = (NEW.tenant_id, NEW.job_id, NEW.id)) THEN
   RAISE EXCEPTION 'V2_DAYWORK_EXTRA_OWNED_BY_SHEET' USING ERRCODE = '23514';
  END IF;
 ELSIF NEW.method IS DISTINCT FROM 'customer_authenticated' THEN
  RAISE EXCEPTION 'V2_DAYWORK_CUSTOMER_APPROVES' USING ERRCODE = '42501';
 END IF;
 RETURN NULL;
END $fn$;
ALTER FUNCTION app.v2_daywork_extra_guard() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.v2_daywork_extra_guard() FROM PUBLIC, jobguard_runtime;
DROP TRIGGER IF EXISTS v2_daywork_extra_revision ON app.variation_revision;
CREATE CONSTRAINT TRIGGER v2_daywork_extra_revision AFTER INSERT ON app.variation_revision
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.v2_daywork_extra_guard();
DROP TRIGGER IF EXISTS v2_daywork_extra_approval ON app.variation_approval;
CREATE TRIGGER v2_daywork_extra_approval AFTER INSERT ON app.variation_approval
 FOR EACH ROW EXECUTE FUNCTION app.v2_daywork_extra_guard();
-- The customer's read of every line of the exact sheet version behind each priced extra, through Q99's customer
-- session checks (the same calls main's customer_variation read makes). Hash and revision match the extra's, so the
-- lines shown are the ones that approval binds.
CREATE OR REPLACE FUNCTION identity.v2_customer_daywork(t uuid, j uuid, c uuid, digest text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE result jsonb;
BEGIN
 IF current_database() <> 'jobguard_v2_local' THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE = '42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text, 387));
 PERFORM app.lp11_open_customer_scope(t, j, c, digest, 'resolve');
 PERFORM identity.customer_portal_use(t, j, c, digest, NULL, 'resolve');
 PERFORM app.lp11_customer_operation('variation');
 SELECT coalesce(jsonb_agg(jsonb_build_object('variationId', s.variation_id, 'revision', rev.revision, 'hash', rev.content_hash,
   'sheetVersion', w.version, 'workDate', w.work_date::text, 'labour', w.labour, 'materials', w.materials, 'note', w.note,
   'labourPence', w.labour_pence, 'materialsPence', w.materials_pence, 'totalPence', w.total_pence) ORDER BY w.work_date, s.variation_id), '[]'::jsonb)
 INTO result
 FROM app.v2_daywork_sheet s
 JOIN app.variation var ON (var.tenant_id, var.job_id, var.id) = (s.tenant_id, s.job_id, s.variation_id)
 JOIN app.variation_revision rev ON (rev.tenant_id, rev.job_id, rev.variation_id, rev.id) = (var.tenant_id, var.job_id, var.id, var.current_revision_id)
 JOIN app.v2_daywork_sheet_version w ON (w.tenant_id, w.job_id, w.revision_id) = (rev.tenant_id, rev.job_id, rev.id)
 WHERE s.tenant_id = t AND s.job_id = j AND var.state IN ('priced', 'approved') AND w.content_hash = rev.content_hash;
 PERFORM app.lp11_close_customer_scope();
 RETURN jsonb_build_object('version', 'v2-customer-daywork.v1', 'jobId', j, 'sheets', result);
END $fn$;
ALTER FUNCTION identity.v2_customer_daywork(uuid, uuid, uuid, text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.v2_customer_daywork(uuid, uuid, uuid, text) FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION identity.v2_customer_daywork(uuid, uuid, uuid, text) TO jobguard_identity;
COMMIT;
