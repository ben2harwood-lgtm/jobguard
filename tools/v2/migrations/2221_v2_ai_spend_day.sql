-- Q131 / SQ-XCHK. One shared daily spend counter for the AI cross-check of spoken-quote money,
-- so the cap holds across every process that runs capture (the web route and the API).
-- Practice tenant only. Runtime reaches the counter only through the two functions below:
-- reserve() books the worst-case cost before a model call and refuses when the cap has no room;
-- settle() swaps the booking for what the call really cost. Amounts are micro-US-dollars.
-- No firm data: the row is keyed by tenant, operation and UTC day.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;
  CREATE TABLE IF NOT EXISTS control_plane.v2_ai_spend_day (
    tenant_id uuid NOT NULL,
    operation text NOT NULL CHECK (operation = 'spoken_quote_money_cross_check'),
    day date NOT NULL,
    reserved_micro bigint NOT NULL DEFAULT 0 CHECK (reserved_micro >= 0),
    spent_micro bigint NOT NULL DEFAULT 0 CHECK (spent_micro >= 0),
    PRIMARY KEY (tenant_id, operation, day)
  );
  REVOKE ALL ON control_plane.v2_ai_spend_day FROM PUBLIC;

  -- Returns the UTC day the booking was made on, or NULL when the cap has no room.
  CREATE OR REPLACE FUNCTION app.v2_ai_spend_reserve(t uuid, op text, worst bigint, cap bigint) RETURNS date
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  DECLARE d date := (clock_timestamp() AT TIME ZONE 'UTC')::date; r control_plane.v2_ai_spend_day;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS NULL
      OR t::text IS DISTINCT FROM current_setting('app.tenant_id', true)
      OR t <> '11111111-1111-4111-8111-111111111111'::uuid
      OR op IS DISTINCT FROM 'spoken_quote_money_cross_check'
      OR worst IS NULL OR worst <= 0 OR cap IS NULL OR cap < 0 THEN
      RAISE EXCEPTION 'AI_SPEND_REFUSED' USING ERRCODE = '42501';
    END IF;
    INSERT INTO control_plane.v2_ai_spend_day (tenant_id, operation, day) VALUES (t, op, d)
      ON CONFLICT DO NOTHING;
    SELECT * INTO r FROM control_plane.v2_ai_spend_day
      WHERE (tenant_id, operation, day) = (t, op, d) FOR UPDATE;
    IF r.reserved_micro + r.spent_micro + worst > cap THEN RETURN NULL; END IF;
    UPDATE control_plane.v2_ai_spend_day SET reserved_micro = reserved_micro + worst
      WHERE (tenant_id, operation, day) = (t, op, d);
    RETURN d;
  END $f$;

  -- Releases a booking made on day d and records the real cost (never less than zero).
  CREATE OR REPLACE FUNCTION app.v2_ai_spend_settle(t uuid, op text, d date, worst bigint, actual bigint) RETURNS void
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS NULL
      OR t::text IS DISTINCT FROM current_setting('app.tenant_id', true)
      OR t <> '11111111-1111-4111-8111-111111111111'::uuid
      OR op IS DISTINCT FROM 'spoken_quote_money_cross_check' OR d IS NULL
      OR worst IS NULL OR worst <= 0 OR actual IS NULL OR actual < 0 THEN
      RAISE EXCEPTION 'AI_SPEND_REFUSED' USING ERRCODE = '42501';
    END IF;
    UPDATE control_plane.v2_ai_spend_day
      SET reserved_micro = greatest(0, reserved_micro - worst), spent_micro = spent_micro + actual
      WHERE (tenant_id, operation, day) = (t, op, d);
  END $f$;

  REVOKE ALL ON FUNCTION app.v2_ai_spend_reserve(uuid, text, bigint, bigint), app.v2_ai_spend_settle(uuid, text, date, bigint, bigint) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_ai_spend_reserve(uuid, text, bigint, bigint), app.v2_ai_spend_settle(uuid, text, date, bigint, bigint) TO jobguard_runtime;
END
$v2$;
COMMIT;
