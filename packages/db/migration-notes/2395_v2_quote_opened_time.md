# 2395 · Quote link opening time (RED)

Only in jobguard_v2_local, the runtime may read the earliest customer session time
for one quote document on its bound firm's job. The session and grant tables stay private.
A successful link sign-in records an opening. It cannot prove that someone read the quote.
No rows change. Existing sessions supply the history, including visits before adoption.

The Q99 seed cases exercise unopened, opened and accepted quotes and a second firm in
the same tenant. To roll back, restore the earlier reader then drop
`app.v2_quote_opened_at(uuid,uuid)` as the migration owner.
