BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_open_fact') IS NULL THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- V2-DF-7: an open fact may come from a question in the job's reviewed spoken quote. The builder
  -- confirms each one; nothing here creates a fact. The proposal is immutable, so the question is
  -- named by its place in proposal.questions, and the span, when there is one, points into that
  -- proposal's capture source.
  ALTER TABLE app.v2_open_fact DROP CONSTRAINT IF EXISTS v2_open_fact_source_check;
  ALTER TABLE app.v2_open_fact ADD COLUMN IF NOT EXISTS source_proposal_id uuid;
  ALTER TABLE app.v2_open_fact ADD COLUMN IF NOT EXISTS source_question_index integer;
  ALTER TABLE app.v2_open_fact ADD COLUMN IF NOT EXISTS source_span_start integer;
  ALTER TABLE app.v2_open_fact ADD COLUMN IF NOT EXISTS source_span_end integer;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_open_fact'::regclass AND conname = 'v2_open_fact_source_kind') THEN
    ALTER TABLE app.v2_open_fact ADD CONSTRAINT v2_open_fact_source_kind CHECK (
      source IN ('builder_logged', 'spoken_quote')
      AND (source = 'spoken_quote') = (source_proposal_id IS NOT NULL)
      AND (source_proposal_id IS NULL) = (source_question_index IS NULL)
      AND (source_question_index IS NULL OR source_question_index BETWEEN 0 AND 199)
      AND (source <> 'spoken_quote' OR kind = 'customer_choice')
      AND (source_span_start IS NULL) = (source_span_end IS NULL)
      AND (source_span_start IS NULL OR (source = 'spoken_quote' AND source_span_start >= 0 AND source_span_end > source_span_start))
    );
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_open_fact'::regclass AND conname = 'v2_open_fact_source_proposal_fk') THEN
    ALTER TABLE app.v2_open_fact ADD CONSTRAINT v2_open_fact_source_proposal_fk
      FOREIGN KEY (tenant_id, job_id, source_proposal_id) REFERENCES app.job_record_proposal (tenant_id, job_id, id);
  END IF;
  -- One fact per spoken question, however many times it is offered.
  CREATE UNIQUE INDEX IF NOT EXISTS v2_open_fact_spoken_question_uq
    ON app.v2_open_fact (tenant_id, job_id, source_proposal_id, source_question_index)
    WHERE source_proposal_id IS NOT NULL;

  -- A spoken question the builder said is not needed. It is never offered again on that job.
  CREATE TABLE IF NOT EXISTS app.v2_spoken_question_dismissal (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    proposal_id uuid NOT NULL,
    question_index integer NOT NULL CHECK (question_index BETWEEN 0 AND 199),
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, proposal_id, question_index),
    -- Command ids are unique per tenant, so one id reused on another job is a conflict, not a second dismissal.
    UNIQUE (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id, proposal_id) REFERENCES app.job_record_proposal (tenant_id, job_id, id)
  );
  ALTER TABLE app.v2_spoken_question_dismissal ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_spoken_question_dismissal FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_spoken_question_dismissal_runtime ON app.v2_spoken_question_dismissal;
  CREATE POLICY v2_spoken_question_dismissal_runtime ON app.v2_spoken_question_dismissal TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_spoken_question_dismissal.tenant_id, v2_spoken_question_dismissal.job_id)
    ));
  -- FL-1 rule: a restrictive firm lock so runtime only sees dismissals on jobs the firm can see.
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_spoken_question_dismissal;
  CREATE POLICY v2_practice_firm ON app.v2_spoken_question_dismissal AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_spoken_question_dismissal.tenant_id, v2_spoken_question_dismissal.job_id)));
  REVOKE ALL ON app.v2_spoken_question_dismissal FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_spoken_question_dismissal TO jobguard_runtime;
END
$v2$;
COMMIT;
