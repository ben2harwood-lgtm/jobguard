-- DF-12B (migration 2266): erasing a job's saved words also erases their copies. Desktop Codex P1 on #1353: Final
-- Check freezes the whole capture row (its text and bytes) in app.final_check_processing_source.frozen_input for a
-- 'builder_capture_not_scanned' source (0264/0295/0698), and the quote review keeps a verbatim
-- app.proposal_review_line.source_excerpt. 2238's erase blanked only app.capture_source, so the words stayed
-- recoverable from both.
-- Inside the V2 database only, this migration:
-- 1. Redefines 2238's app.v2_saved_words_erase with its body plus two steps, while the erase setting still names the
--    source: each frozen copy of that source becomes the erased capture row (to_jsonb of it, exactly what a manifest
--    frozen after the erase would hold), and each review excerpt of a proposal read from that source is cleared.
-- 2. Lets app.final_check_processing_source take that one change. 0238's statement-level final_check_no_mutation
--    trigger refused every UPDATE; it is replaced by the same trigger for DELETE and TRUNCATE only, plus a row-level
--    UPDATE guard that allows only the erase routine's own role, for the source its setting names, setting
--    frozen_input to the current erased capture row and changing nothing else. input_hash keeps the hash of what was
--    frozen, as capture_source keeps its sha256, so the record still shows what was checked, without the words.
-- 3. Backfills: a source erased before this migration (under 2238's routine) has its frozen copies and review
--    excerpts erased now, the same way, so every erasure receipt means the copies are gone. Rerunning changes nothing.
--    It runs as the migrating administrator (row security admits jobguard_migration only inside a bound request), so
--    the guard also admits a superuser that sets app.v2_erase_backfill = '2266', under the same row checks.
-- Unchanged: 2238's check trigger and its keep-period rules, the capture_source guard, owners and grants (CREATE OR
-- REPLACE keeps them). Main's databases: a no-op.
BEGIN;

DO $v2$
DECLARE
  erased text[];
  pair text;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_saved_words_erasure') IS NULL THEN
    RETURN;
  END IF;

  -- Read as the migrating administrator: the receipts' row security admits only runtime.
  SELECT array_agg(e.tenant_id::text || ':' || e.source_id::text ORDER BY e.tenant_id, e.source_id) INTO erased
    FROM app.v2_saved_words_erasure e;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_final_check_source_erase_guard()
  RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    -- The erase routine's own role, or the administrator running this migration's backfill (step 3) under its setting.
    IF (current_user = 'jobguard_migration' OR (coalesce(current_setting('app.v2_erase_backfill', true), '') = '2266'
          AND EXISTS (SELECT FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper)))
      AND OLD.source_kind = 'builder_capture_not_scanned'
      AND coalesce(current_setting('app.v2_erasing_source', true), '') = OLD.tenant_id::text || ':' || OLD.source_ref::text
      AND NEW.frozen_input IS NOT DISTINCT FROM (SELECT to_jsonb(c) FROM app.capture_source c
        WHERE (c.tenant_id, c.id) = (OLD.tenant_id, OLD.source_ref) AND c.content_text = '' AND c.content_bytes = '\x'::bytea)
      AND to_jsonb(NEW) - 'frozen_input' = to_jsonb(OLD) - 'frozen_input' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'commercial revisions and snapshots are immutable' USING ERRCODE = '55000';
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_final_check_source_erase_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS final_check_no_mutation ON app.final_check_processing_source;
  CREATE TRIGGER final_check_no_mutation BEFORE DELETE OR TRUNCATE ON app.final_check_processing_source
    FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
  DROP TRIGGER IF EXISTS v2_final_check_source_erase_guard ON app.final_check_processing_source;
  CREATE TRIGGER v2_final_check_source_erase_guard BEFORE UPDATE ON app.final_check_processing_source
    FOR EACH ROW EXECUTE FUNCTION app.v2_final_check_source_erase_guard();

  CREATE OR REPLACE FUNCTION app.v2_saved_words_erase()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    caller_tenant text := current_setting('app.tenant_id', true);
    changed integer;
  BEGIN
    PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
    PERFORM set_config('app.v2_erasing_source', NEW.tenant_id::text || ':' || NEW.source_id::text, true);
    UPDATE app.capture_source SET content_text = '', content_bytes = '\x'::bytea,
        acquisition_metadata = acquisition_metadata - 'rawFinalText'
      WHERE (tenant_id, id) = (NEW.tenant_id, NEW.source_id);
    GET DIAGNOSTICS changed = ROW_COUNT;
    -- DF-12B: Final Check's frozen copies of this source become the erased row.
    UPDATE app.final_check_processing_source ps SET frozen_input = to_jsonb(c)
      FROM app.capture_source c
      WHERE (c.tenant_id, c.id) = (NEW.tenant_id, NEW.source_id)
        AND ps.tenant_id = NEW.tenant_id AND ps.source_kind = 'builder_capture_not_scanned' AND ps.source_ref = NEW.source_id;
    -- DF-12B: the review's quoted excerpts of the words, for every proposal read from this source.
    UPDATE app.proposal_review_line l SET source_excerpt = NULL
      FROM app.proposal_review r JOIN app.job_record_proposal p ON (p.tenant_id, p.id) = (r.tenant_id, r.proposal_id)
      WHERE (l.tenant_id, l.review_id) = (r.tenant_id, r.id) AND (p.tenant_id, p.source_id) = (NEW.tenant_id, NEW.source_id)
        AND l.source_excerpt IS NOT NULL;
    PERFORM set_config('app.v2_erasing_source', '', true);
    PERFORM set_config('app.tenant_id', coalesce(caller_tenant, ''), true);
    IF changed <> 1 THEN
      RAISE EXCEPTION 'KEEPING_SOURCE_NOT_FOUND' USING ERRCODE = '22023';
    END IF;
    RETURN NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_saved_words_erase() FROM PUBLIC;

  -- 3. Sources erased before 2266: the same two steps, under the same setting the guard checks. Run as the migrating
  -- administrator, because row security admits jobguard_migration only inside a bound request.
  RESET ROLE;
  PERFORM set_config('app.v2_erase_backfill', '2266', true);
  FOREACH pair IN ARRAY coalesce(erased, '{}'::text[]) LOOP
    PERFORM set_config('app.v2_erasing_source', pair, true);
    UPDATE app.final_check_processing_source ps SET frozen_input = to_jsonb(c)
      FROM app.capture_source c
      WHERE (c.tenant_id, c.id) = (split_part(pair, ':', 1)::uuid, split_part(pair, ':', 2)::uuid)
        AND ps.tenant_id = c.tenant_id AND ps.source_kind = 'builder_capture_not_scanned' AND ps.source_ref = c.id
        AND ps.frozen_input IS DISTINCT FROM to_jsonb(c);
    UPDATE app.proposal_review_line l SET source_excerpt = NULL
      FROM app.proposal_review r JOIN app.job_record_proposal p ON (p.tenant_id, p.id) = (r.tenant_id, r.proposal_id)
      WHERE (l.tenant_id, l.review_id) = (r.tenant_id, r.id)
        AND (p.tenant_id, p.source_id) = (split_part(pair, ':', 1)::uuid, split_part(pair, ':', 2)::uuid)
        AND l.source_excerpt IS NOT NULL;
  END LOOP;
  PERFORM set_config('app.v2_erasing_source', '', true);
  PERFORM set_config('app.v2_erase_backfill', '', true);
END
$v2$;
COMMIT;
