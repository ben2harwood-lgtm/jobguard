-- PH-6 (review B7): what a restore must bring back, one line per table and sequence. backup.sh runs it at backup
-- time, with the apps stopped, and keeps the output (encrypted) beside the dump; runbook section 7 runs it on the
-- restored copy and the two must be identical. Each table line is its row count and an md5 of every row in a fixed
-- order (read as the admin login, which reads every row), so it holds no row contents. Also lists foreign keys that
-- are not VALID (there must be none: restore-verify.sh also checks that on its own, so two matching lists of
-- invalid keys can never pass, review Q4 B7.11c). The last line counts the tables listed, which the callers check. Run with: psql -X -q -A -t -v ON_ERROR_STOP=1 -U jobguard_v2_admin -d jobguard_v2_local
SET TimeZone = 'UTC';
SET DateStyle = 'ISO, YMD';
SET IntervalStyle = 'postgres';
SET extra_float_digits = 1;
SET bytea_output = 'hex';
SELECT 'table ' || n.nspname || '.' || c.relname || ' ' ||
  (xpath('/row/d/text()', query_to_xml(format(
    'SELECT count(*)::text || '' '' || md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), '''')) AS d FROM ONLY %I.%I t',
    n.nspname, c.relname), false, true, '')))[1]::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
ORDER BY n.nspname, c.relname;
SELECT 'sequence ' || schemaname || '.' || sequencename || ' ' || coalesce(last_value::text, 'unused')
FROM pg_sequences ORDER BY schemaname, sequencename;
SELECT 'invalid-foreign-key ' || conrelid::regclass::text || ' ' || conname
FROM pg_constraint WHERE contype = 'f' AND NOT convalidated ORDER BY 1;
SELECT 'tables-total ' || count(*)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%';
