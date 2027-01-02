# 2400 · App store reviewer sign-in: marked firms and switchings-on

Risk: RED (sign-in). V2 only: it applies only on `jobguard_v2_local`. New tables and functions; nothing existing changes.

- `control_plane.v2_store_review_firm` (append-only): the made-up firms. Only the operator's
  `app.v2_pilot_invite_store_review_owner(firm name, address)` writes one, in the same transaction that creates the firm
  through 2275's own invite, so an existing firm can never be marked. No app login can run it.
- `control_plane.v2_store_review_activation`: one row each time the set code is switched on, with a keyed digest of the
  settings (never the settings). At most one is open. A row changes once, when it ends, and never opens again.
- `identity.v2_store_review_start(settings digest, firm)`, run by `jobguard_identity` as `api` and `web` start: the same
  settings return the open row; anything else, or no settings, ends it.
- `identity.v2_store_review_state(firm, activation)`: is the firm made up, and is that row still the open one.

Undo: empty the four `JOBGUARD_STORE_REVIEW_*` settings first, then drop the four functions and two tables. The made-up
firm stays as an ordinary pilot firm.
