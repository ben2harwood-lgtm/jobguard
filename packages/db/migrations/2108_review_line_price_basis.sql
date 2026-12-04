-- RT-FIX-24 / #1132 P1-5: a single row priced in place by "One price for the room" records that it stands for the whole
-- room, so the fixed price survives Save and reload. NULL is every other row (unchanged). Nullable and additive: existing
-- rows, grants and row-level security are untouched. Practice data only until Ben deploys it.
BEGIN;

ALTER TABLE app.proposal_review_line ADD COLUMN IF NOT EXISTS price_basis varchar(12)
  CHECK (price_basis IS NULL OR price_basis = 'room_total');

COMMIT;
