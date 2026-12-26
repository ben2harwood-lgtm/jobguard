-- v2-after: 2343_v2_pilot_linked_practice_redeemed
-- CW-46 core (pilot admission). 2343 refuses, inside lp6_session_authority, a linked practice credential whose real
-- membership may not use the pilot. That refusal surfaces late (bind_request fails on a missing authority row), so
-- the builder saw "database unavailable" instead of "signed out". The web's practice gate now asks 2343's own
-- answer first: the runtime may read app.v2_pilot_linked_credential_allowed for the digest of the practice cookie
-- it was handed (the same boolean the session-lookup role already reads). Nothing else changes; rehearsal never
-- calls it.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regprocedure('app.v2_pilot_linked_credential_allowed(text)') IS NULL THEN RETURN; END IF;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_linked_credential_allowed(text) TO jobguard_runtime;
END $v2$;

COMMIT;
