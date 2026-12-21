-- RT-07-F008 / LATER (spoken-quote hardening FINDINGS): billing CSV cells protect a formula starter after leading
-- spaces, tabs or carriage returns, the same rule as packages/core csvCell. Ben approved this migration as "2089"
-- (30 Nov 2026, 11:35 UK). First numbered 2104 in #1162, which never landed; 2353 now (rebuilt on v2/main). Function settings, owner and ACL are kept by CREATE OR REPLACE.
BEGIN;

CREATE OR REPLACE FUNCTION app.cb_csv_cell(v text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT '"'||replace(CASE WHEN left(v,1)=ANY(ARRAY['=','+','-','@',chr(39),chr(9),chr(13)])
   OR v ~ ('^['||chr(32)||chr(9)||chr(13)||']+[=+@-]') THEN chr(39)||v ELSE v END,'"','""')||'"'
$$;

COMMIT;
