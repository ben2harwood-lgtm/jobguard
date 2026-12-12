# DF-12B · erase the copies of saved words · RED

2266 runs only in jobguard_v2_local, in the V2 bootstrap after 2238. The shared runner and every main database treat
it as a no-op. It fixes desktop Codex's P1 on the merged #1353: 2238's erase blanked `app.capture_source` only, but
Final Check freezes the whole capture row (text and bytes) in `app.final_check_processing_source.frozen_input` for a
`builder_capture_not_scanned` source (0264/0295/0698), and the quote review keeps a verbatim
`app.proposal_review_line.source_excerpt`. So the words could still be recovered after the builder was told they were
erased.

Changes:
- `app.v2_saved_words_erase` (2238's AFTER INSERT definer on `app.v2_saved_words_erasure`) keeps 2238's body and,
  while its erase setting still names the source, sets each frozen copy of that source to `to_jsonb` of the erased
  capture row, which is exactly what a manifest frozen after the erase would hold. It also clears `source_excerpt`
  on every review line of every proposal read from that source.
- `app.final_check_processing_source`: 0238's statement-level `final_check_no_mutation` refused every UPDATE, DELETE
  and TRUNCATE. It is recreated for DELETE and TRUNCATE only. A new row-level BEFORE UPDATE guard,
  `app.v2_final_check_source_erase_guard`, allows exactly one change: by `jobguard_migration` (the erase routine's
  role), for a `builder_capture_not_scanned` row whose source the erase setting names, with `frozen_input` equal to the
  current erased capture row and every other column unchanged. Any other update raises the same immutable error.
  `input_hash` keeps the hash of what was frozen, as `capture_source` keeps its `sha256`, so the record still shows
  what was checked, without the words.
- The Work-tab card now says "saved notes (spoken and typed)" (the erase covers typed notes too, Codex P2). It names
  the Final Check copy and the review excerpts it erases, and says the quote, its lines and questions and other records
  stay until the job's records are deleted and can still hold short pieces of the words. Deleting those is the next
  DF-12 piece.

Unchanged: 2238's check trigger and its keep-period rules, the capture_source guard, owners and grants
(CREATE OR REPLACE keeps them; the guard has no grants). No table or column changes.

Proof (tools/v2/seed.integration.test.mjs, "DF-12B"):
- A job goes through a real lock and Final Check request, and the frozen copy holds the words.
- After the erase, a scan of every table finds the full words nowhere, each frozen copy equals the erased row, no
  review excerpt is left, and the export holds no copy.
- A direct update, an update under the erase setting by another role, and a delete are all refused.
- Owner, security and the trigger set are as stated, and 2266 is safe to run twice.

Rollback: rerun 2238's definition of `app.v2_saved_words_erase`, drop `v2_final_check_source_erase_guard`, and
recreate 0238's statement trigger for UPDATE OR DELETE OR TRUNCATE (forward fix preferred).

## Backfill (desktop Codex round 1 on #1400)

Sources erased before 2266, under 2238's routine, still had their Final Check copies and review excerpts. 2266 now
erases those too, for every row in `app.v2_saved_words_erasure`. Row security admits `jobguard_migration` only inside a
bound request, so the backfill runs as the migrating administrator. The row guard admits it only when
`app.v2_erase_backfill = '2266'` is set, and then only for the same change as the erase routine (the erased capture row,
nothing else). Rerunning changes nothing. Seed test: "DF-12B: 2266 erases the copies of words that were erased before it ran".
