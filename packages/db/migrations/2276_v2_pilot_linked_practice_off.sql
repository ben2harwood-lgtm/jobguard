BEGIN;

DO $v2$
DECLARE
  definition text;
  branch constant text := 'IF practice_kind=''credential'' THEN';
  guarded constant text := E'IF practice_kind=''credential'' THEN\n  IF app.v2_is_pilot() THEN RETURN; END IF;';
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  -- Preserve 0765's current definition, owner and grants, including 2001's
  -- database fence if the V2 administrator pass already applied it.
  definition := pg_get_functiondef('app.lp6_session_authority(text,text,uuid)'::regprocedure);
  IF strpos(definition, guarded)>0 THEN RETURN; END IF;
  IF array_length(string_to_array(definition,branch),1)<>2 THEN
    RAISE EXCEPTION 'V2_LINKED_PRACTICE_BODY_CHANGED';
  END IF;
  EXECUTE replace(definition,branch,guarded);
END $v2$;

COMMIT;
