-- CW-02 LATER (b), Ben's review 19 Dec: a pre-filled bare amount ("You said “six hundred” with no pounds. Is that £600
-- for ...?") is confirmed only by the builder pressing the confirm button. Until now the button was recognised by its
-- exact words, so typing "Yes, £600 is right" counted as a press. The question now records the press itself:
-- confirmed_by = 'button' (NULL for every other answer, and for every existing row). Nullable and additive like 2108:
-- existing rows, grants and row-level security are untouched. An answer marked as a press must be an answer.
BEGIN;

ALTER TABLE app.proposal_review_question ADD COLUMN IF NOT EXISTS confirmed_by varchar(12)
  CHECK (confirmed_by IS NULL OR (confirmed_by = 'button' AND disposition = 'answered'));

COMMIT;
