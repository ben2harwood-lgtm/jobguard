# 2282 · V2 handover release by link, and acknowledgement of receipt

V2-only, inside the same `DO $v2$` fence as 2281 (database name, practice firm policy),
and it returns early when `app.v2_handover_version` is absent. The checked V2 bootstrap
applies 2282 after 2281 (G2), and the two app tables carry the same restrictive `v2_practice_firm` lock as every V2 table. Practice tenant only. Running it twice changes nothing.

New tables, append-only (`reject_immutable_authorization_record` on UPDATE and DELETE),
RLS enabled and forced, runtime policy tenant plus job visibility (the job's practice-firm
policy confines the firm):

- `app.v2_handover_release`: one link for one saved version (FK to `v2_handover_version`)
  and one recipient, the job's current customer email, with the party binding and customer
  revision it came from (FKs), so G4 can tell when a later correction replaced it. The token is stored only as
  `sha256` (`token_hash`). Expiry at most 90 days. The firm's name is kept as released.
  An AFTER INSERT guard requires the version's own `content_hash`, and site completion as
  the builder records it: WorkState's finish marker, the job's latest `finished_on_site` or
  `finished_cancelled` event, is `finished_on_site` ("Finished on site", WorkState.finish;
  `V2_HANDOVER_SITE_NOT_COMPLETE`). Only cancelling the finish undoes it: a close, a resume or an
  administrative reopen after the account is locked (when finishing again is refused) keeps it.
  Close-out can lock the final account with no finish, and 0749 then refuses one, so a lock made
  after the latest finish marker (or with none) also counts. Release never requires the lock. It never reads
  per-item `scope_progress`, so a job of any number of lines can release. It also refuses a
  release of a version older than one already released (`V2_HANDOVER_RELEASE_STALE`), so a stale
  tab can't put an older version back in front of the customer. The repository takes the
  0201 finish lock (key 144) after G2's handover lock, so a finish can't be cancelled mid-release.
  Release never reads the final-account lock, invoices or payments. Runtime may select and insert.
- `app.v2_handover_acknowledgement`: receipt only, one row per release with a time and
  nothing else. No watchdog trigger, because `guard_watchdog_input` needs a bound request
  actor and a link has none. Runtime may only read it.

The link side copies E2's reply link (2029) and F7M's crew link (2041): a private
per-transaction scope row in `control_plane.v2_handover_link_scope`, a failure-times
table for a coarse limit (no hash or token), `jobguard_migration` policies only for the
one job the scope names, and owner functions `v2_handover_link_open`,
`v2_handover_link_acknowledge` and `v2_handover_link_close`, the only ones runtime may
execute. An unknown or expired link is one refusal (`HANDOVER_LINK_REFUSED`). A link
whose version has a newer release still opens, read-only, with `newerAvailable` and
nothing else about the newer release.

Audit: `v2.handover.released` from the builder's ordinary sealed transaction, and one
`v2.handover.acknowledged` per new receipt with `actorRef: handover_link:<releaseId>`,
through `v2_handover_link_audit_tenant` and `v2_handover_link_audit_take`, which allow
exactly that one event for the scope's release. References and hashes only.
