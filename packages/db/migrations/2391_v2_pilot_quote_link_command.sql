-- v2-after: 2348_v2_pilot_customer_quote_link
-- CW-47 quote send, outside review (Codex section A, 29 Dec 2026, BA11 on #1711): an old Send request replayed after
-- the builder withdrew the link, once the one-minute pace had passed, issued a new link and email with no fresh tap.
-- 2348 only refused while a LIVE link existed for the quote version. From here:
-- 1. app.v2_pilot_link_command records the command behind every pilot link with what it sent (job, quote version,
--    recipient), so one command issues at most one link, whatever happens to that link later. Only jobguard_migration
--    reads or writes it.
-- 2. app.v2_pilot_issue_customer_link(..., command, replaces) is the only issuer runtime may call. It runs 2348's issuer
--    (unchanged, now callable by its owner only) and then, in the same transaction:
--    - the caller's own session, firm and job are checked first; only then is the command looked up, and only among this
--      firm's own commands (a command id is unique per firm, and requests carrying one id wait for each other, so two
--      sent at the same moment for different jobs can't both get past the lookup);
--    - the same command again for the same job, version and recipient answers CUSTOMER_LINK_ALREADY_SENT before any
--      write (a retry or a replay sends nothing); the same command for anything else answers COMMAND_CONFLICT;
--    - a first send for a quote version that already had a link to the same address (live or ended) answers
--      CUSTOMER_LINK_ENDED and keeps nothing, so a withdrawn link is never brought back by an old request; a corrected
--      customer address is a first send of its own (and, as in 2348, ends the old link);
--    - sending that version again is its own command naming the ended link it replaces (QUOTE_CHANGED if that is not
--      the newest link for the version), and each ended link is replaced at most once.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regprocedure('app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text)') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  -- 1. The command behind each pilot link. Insert-only.
  CREATE TABLE IF NOT EXISTS app.v2_pilot_link_command (
    tenant_id uuid NOT NULL, grant_id uuid NOT NULL, kind text NOT NULL CHECK (kind IN ('quote')),
    command_id uuid NOT NULL, replaces_grant_id uuid,
    -- What the command sent, so a reused command id is matched against it (never trusted on its id alone).
    job_id uuid NOT NULL, quote_revision_id uuid NOT NULL, recipient text NOT NULL,
    -- The firm behind the send (the builder's practice session digest, which the job carries): one command id per firm.
    firm_digest text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, grant_id),
    CONSTRAINT v2_pilot_link_command_firm_command UNIQUE (tenant_id, firm_digest, command_id),
    UNIQUE (tenant_id, replaces_grant_id),
    CHECK (replaces_grant_id IS DISTINCT FROM grant_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES app.customer_portal_grant (tenant_id, id),
    FOREIGN KEY (tenant_id, replaces_grant_id) REFERENCES app.customer_portal_grant (tenant_id, id)
  );
  REVOKE ALL ON TABLE app.v2_pilot_link_command FROM PUBLIC;
  ALTER TABLE app.v2_pilot_link_command ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_link_command FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_pilot_link_command_definer ON app.v2_pilot_link_command;
  CREATE POLICY v2_pilot_link_command_definer ON app.v2_pilot_link_command TO jobguard_migration USING (true) WITH CHECK (true);
  CREATE OR REPLACE FUNCTION app.v2_pilot_link_command_immutable() RETURNS trigger
   LANGUAGE plpgsql SET search_path=pg_catalog AS $immutable$
  BEGIN RAISE EXCEPTION 'PILOT_LINK_COMMAND_IMMUTABLE' USING ERRCODE='42501'; END $immutable$;
  REVOKE ALL ON FUNCTION app.v2_pilot_link_command_immutable() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_pilot_link_command_immutable BEFORE UPDATE OR DELETE ON app.v2_pilot_link_command
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_link_command_immutable();

  -- 2. 2348's issuer stays as it is, but only this routine (its owner) may call it now.
  REVOKE EXECUTE ON FUNCTION app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text) FROM jobguard_runtime;
  CREATE OR REPLACE FUNCTION app.v2_pilot_issue_customer_link(t uuid, j uuid, c uuid, session_digest text, link_digest text, content text,
    command uuid, replaces uuid) RETURNS uuid
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $issue$
  DECLARE o uuid; g app.customer_portal_grant; revision_id uuid; newest uuid; earlier app.v2_pilot_link_command; recipient text;
  BEGIN
   -- First the caller: the bound request, the pilot, and the builder's own job (2348 checks all of this again, fully).
   PERFORM app.current_actor();
   IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
    OR t IS DISTINCT FROM app.current_tenant()
    OR (SELECT membership_id FROM app.authenticate_practice_session(session_digest,app.current_tenant())) IS DISTINCT FROM app.current_actor() THEN
    RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
   END IF;
   IF current_database()<>'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_is_pilot() THEN
    RAISE EXCEPTION 'PILOT_SEND_UNAVAILABLE' USING ERRCODE='42501'; END IF;
   IF NOT EXISTS(SELECT 1 FROM app.job WHERE tenant_id=t AND id=j AND practice_session_digest=session_digest) THEN
    RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   IF command IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   -- Then the command, among this firm's own commands only. Requests carrying the same command id for this firm queue
   -- here until the first one commits or rolls back, so the lookup below always sees an earlier send (whatever its job);
   -- the firm's unique command id is the backstop.
   PERFORM pg_advisory_xact_lock(hashtextextended('v2_pilot_link_command|'||t::text||'|'||session_digest||'|'||command::text, 0));
   SELECT k.* INTO earlier FROM app.v2_pilot_link_command k
    WHERE k.tenant_id=t AND k.firm_digest=session_digest AND k.command_id=command;
   -- The same command again (a double tap, a retry, an old request replayed long after): never a second link, and
   -- nothing runs. The same id for another job, quote version or recipient is a different request: refused.
   IF earlier.grant_id IS NOT NULL THEN
    SELECT d.quote_revision_id, lower(d.customer->>'email') INTO revision_id, recipient FROM app.quote_document_version d
     WHERE d.tenant_id=t AND d.job_id=j AND d.id::text=split_part(content,'/',4);
    IF earlier.job_id IS DISTINCT FROM j OR earlier.quote_revision_id IS DISTINCT FROM revision_id OR earlier.recipient IS DISTINCT FROM recipient THEN
     RAISE EXCEPTION 'COMMAND_CONFLICT' USING ERRCODE='P0001'; END IF;
    RAISE EXCEPTION 'CUSTOMER_LINK_ALREADY_SENT' USING ERRCODE='P0001';
   END IF;
   -- 2348's checks and writes: request binding, owner, pilot, live link, one-minute pace, ends the job's older links.
   o:=app.v2_pilot_issue_customer_link(t,j,c,session_digest,link_digest,content);
   SELECT * INTO g FROM app.customer_portal_grant WHERE tenant_id=t AND job_id=j AND outbox_id=o;
   SELECT d.quote_revision_id, lower(d.customer->>'email') INTO revision_id, recipient
     FROM app.quote_document_version d WHERE d.tenant_id=t AND d.job_id=j AND d.id=g.quote_document_id;
   IF g.id IS NULL OR revision_id IS NULL OR recipient IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
   -- The newest earlier link for this same quote version to this same address (any copy of it), live or ended.
   SELECT x.id INTO newest FROM app.customer_portal_grant x
     JOIN app.quote_document_version d ON (d.tenant_id,d.job_id,d.id)=(x.tenant_id,x.job_id,x.quote_document_id)
    WHERE x.tenant_id=t AND x.job_id=j AND x.id<>g.id AND d.quote_revision_id=revision_id AND lower(d.customer->>'email')=recipient
    ORDER BY x.issued_at DESC, x.id DESC LIMIT 1;
   -- A first send for a version that was already sent: the raise undoes 2348's writes, so nothing is kept or emailed.
   IF replaces IS NULL AND newest IS NOT NULL THEN RAISE EXCEPTION 'CUSTOMER_LINK_ENDED' USING ERRCODE='P0001'; END IF;
   -- Sending again names the link it replaces, which must be this version's newest (2348 has already refused a live one).
   IF replaces IS NOT NULL AND newest IS DISTINCT FROM replaces THEN RAISE EXCEPTION 'QUOTE_CHANGED' USING ERRCODE='P0001'; END IF;
   INSERT INTO app.v2_pilot_link_command(tenant_id,grant_id,kind,command_id,replaces_grant_id,job_id,quote_revision_id,recipient,firm_digest)
   VALUES (t,g.id,'quote',command,replaces,j,revision_id,recipient,session_digest);
   RETURN o;
  END $issue$;
  REVOKE ALL ON FUNCTION app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text,uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text,uuid,uuid) TO jobguard_runtime;

  RESET ROLE;
END $v2$;

COMMIT;
