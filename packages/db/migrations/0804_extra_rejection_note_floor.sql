-- Enterprise R1 F (#1161 LATER 7+8, after #1274): the database note rule matches the shared core rule (rejectionNoteV1).
-- app.xa_rejection_note_valid (0788) treated only ASCII whitespace as blank and did not refuse U+061C (Arabic letter mark), so a note of
-- no-break spaces, ideographic spaces or zero-width characters, or one carrying U+061C, passed the CHECK on app.extra_rejection_note while the API
-- refused it. Now the database refuses the same notes on its own:
--   * blank = only Unicode whitespace as JavaScript's \s defines it (tab, LF, VT, FF, CR, space, U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029,
--     U+202F, U+205F, U+3000, U+FEFF) and the zero-width characters U+200B-U+200D, U+2060;
--   * refused anywhere: C0 and C1 controls except tab, LF and CR, DEL, U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069.
--   * 1..500 code points, as before (500 code points is at most 1,000 UTF-16 units, the core rule's first bound). NUL and lone surrogates cannot
--     be stored in PostgreSQL text at all.
-- Same signature, owner, search path and ACL (EXECUTE for the owner only); still IMMUTABLE. Existing notes are not rechecked: a CHECK that
-- calls the function is evaluated on insert, and the notes are immutable rows. Forward fix only: a corrective migration can restore the 0788 body.
BEGIN;

CREATE OR REPLACE FUNCTION app.xa_rejection_note_valid(p_note text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(char_length(p_note) BETWEEN 1 AND 500
  AND p_note !~ '^[\u0009-\u000D \u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]*$'
  AND p_note !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]',false)
$$;
COMMIT;
