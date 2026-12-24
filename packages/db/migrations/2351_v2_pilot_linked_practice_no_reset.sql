-- v2-after: 2273_v2_deployment, 2343_v2_pilot_linked_practice_redeemed
-- CW-46 reset (planner 21 Dec 2026, pilot must-have). Linked practice's "reset" action (0741
-- identity.enter_linked_practice) gives the firm a NEW owner digest and revokes the old one. Every pilot job is
-- stamped with that owner digest, so in the pilot a reset would orphan every job a real firm has. 2351 adds one
-- guard line at the top of identity.enter_linked_practice: in the pilot (app.v2_is_pilot()) the reset action refuses
-- PRACTICE_RESET_UNAVAILABLE before anything is read or written. "enter" is unchanged. Rehearsal is unchanged (the
-- guard needs app.v2_is_pilot()). The rest of the definition, its owner and grants are kept.
BEGIN;

DO $v2$
DECLARE
  definition text;
  anchor constant text := E'DECLARE p record; active text; next_owner text; prior record;\nBEGIN\n';
  guard constant text := E' IF app.v2_is_pilot() AND command->>''action''=''reset'' THEN\n  RAISE EXCEPTION ''PRACTICE_RESET_UNAVAILABLE'' USING ERRCODE=''42501''; END IF;\n';
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  definition := pg_get_functiondef('identity.enter_linked_practice(text,text,jsonb,text)'::regprocedure);
  -- Already guarded (every V2 bootstrap pass re-runs the late V2 migrations): nothing to do.
  IF position(guard IN definition) > 0 THEN RETURN; END IF;
  IF array_length(string_to_array(definition, anchor), 1) <> 2 THEN
    RAISE EXCEPTION 'V2_LINKED_PRACTICE_ENTRY_CHANGED';
  END IF;
  EXECUTE replace(definition, anchor, anchor || guard);
END $v2$;

COMMIT;
