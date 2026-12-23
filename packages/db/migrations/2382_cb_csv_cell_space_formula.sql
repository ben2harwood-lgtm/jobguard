-- RT-07-F008 / LATER (spoken-quote hardening FINDINGS): billing CSV cells protect a formula starter after leading
-- spaces or control characters, the same rule as packages/core csvCell. Outside review (batch 15, 22 Dec): the first
-- version covered only space, tab and CR, so a line feed (or any other control character) before "=" got through.
-- Now: a cell that starts with any control character (chr 1-31 or 127) is prefixed, and so is a formula starter after
-- any run of spaces and control characters. PostgreSQL text never holds chr(0). Ben approved this migration as "2089"
-- (30 Nov 2026, 11:35 UK). First numbered 2104 in #1162, which never landed; 2353 when rebuilt on v2/main; 2382 now (renumbered above the base at landing). Function settings, owner and ACL are kept by CREATE OR REPLACE.
BEGIN;

CREATE OR REPLACE FUNCTION app.cb_csv_cell(v text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT '"'||replace(CASE WHEN left(v,1)=ANY(ARRAY['=','+','-','@',chr(39)])
   OR ascii(left(v,1)) BETWEEN 1 AND 31 OR ascii(left(v,1))=127
   OR v ~ ('^['||chr(1)||'-'||chr(32)||chr(127)||']+[=+@-]') THEN chr(39)||v ELSE v END,'"','""')||'"'
$$;

COMMIT;
