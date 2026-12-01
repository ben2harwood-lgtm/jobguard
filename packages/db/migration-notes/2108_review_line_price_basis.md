# 2108 — review line price basis (RT-FIX-24, #1132 P1-5)

Adds one nullable column, `app.proposal_review_line.price_basis`, which is `'room_total'` only on a single review row
priced in place by "One price for the room", and NULL everywhere else. The review screen and scope confirmation keep such a
row at quantity 1 after Save and reload, as they already do for a combined row.

No backfill, no existing row, grant, policy or routine changes. Forward fix: append a migration; dropping the column would
lose the fixed-price marker on saved reviews. Practice data only until Ben deploys it.

Deploy order: run 2108 before deploying the code that saves review lines. The repository now writes `price_basis` on
every review save, so code ahead of the migration would fail every review save.
