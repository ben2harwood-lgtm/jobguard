# 2108 — review line price basis (RT-FIX-24, #1132 P1-5)

Adds one nullable column, `app.proposal_review_line.price_basis`, which is `'room_total'` only on a single review row
priced in place by "One price for the room", and NULL everywhere else. The review screen and scope confirmation keep such a
row at quantity 1 after Save and reload, as they already do for a combined row.

No backfill, no existing row, grant, policy or routine changes. Forward fix: append a migration; dropping the column would
lose the fixed-price marker on saved reviews. Practice data only until Ben deploys it.

Deploy order: run 2108 before deploying the code that saves review lines. The repository now writes `price_basis` on
every review save, so code ahead of the migration would fail every review save.

Rows saved before 2108 (desktop review 7310747560 P1-2): no upgrade path is needed, and none could be exact. A single row
priced in place by "One price for the room" can only come from the unreleased RT-FIX-24 code. v2/main has never had
"One price for the room". The only saved reviews made with it are synthetic practice data on the Mac preview.

So 2108 must reach v2/main together with RT-FIX-24 (#1148), on the #1132 train, before any real review is saved. Any
practice row that lost its marker reads as an ordinary row. A builder can set the room price again, which writes the
marker.

A merge never takes in a room-priced row. The screen refuses it with "Clear the room price before merging". The server
lineage check (core `reviewLineageProblems`) refuses a counted row whose parent held the room price unless that row
holds it too.
