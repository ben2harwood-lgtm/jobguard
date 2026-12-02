-- Q93 / V2 price book provenance. A quote line priced from the firm's own price book says so: its rate came from
-- the book, not typed and not an accepted suggestion. V2 database only; elsewhere the 0009 checks are unchanged.
BEGIN;

DO $v2$
DECLARE
  item record;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- 0009 wrote these checks inline, so find each one by its column rather than by a generated name.
  FOR item IN
    SELECT c.conrelid::regclass AS relation, c.conname
    FROM pg_constraint c
    WHERE c.contype = 'c'
      AND ((c.conrelid = 'app.quote_line'::regclass AND pg_get_constraintdef(c.oid) LIKE '%rate_provenance%')
        OR (c.conrelid = 'app.rate_book_observation'::regclass AND pg_get_constraintdef(c.oid) LIKE '%provenance%'))
      AND pg_get_constraintdef(c.oid) LIKE '%suggestion_accepted%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', item.relation, item.conname);
  END LOOP;
  ALTER TABLE app.quote_line ADD CONSTRAINT quote_line_rate_provenance_check
    CHECK (rate_provenance IN ('entered', 'suggestion_accepted', 'price_book'));
  ALTER TABLE app.rate_book_observation ADD CONSTRAINT rate_book_observation_provenance_check
    CHECK (provenance IN ('entered', 'suggestion_accepted', 'price_book'));
END
$v2$;

COMMIT;
