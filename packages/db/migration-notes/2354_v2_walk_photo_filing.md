# 2354 · WALK-PHOTO: walk photo filing for the needs-room tray (RED)

Replaces #973 (its 2029, which never landed), rebuilt on v2/main. Only the dedicated `jobguard_v2_local` database with
the 2001 firm policy is changed; other databases return before any change. It runs after the closed V2 list, in number
order (tools/v2/schema.mjs), after 2217 (the walk record), whose `app.v2_walk_session` and `app.v2_walk_entry` it reads.

No backfill. The new table records append-only revisions of an explicit photo-to-room filing, keyed by tenant, job,
walk session, photo capture order and expected version. Walk entries are never changed: a photo still belongs to the room
above it by capture order, and a filing overlays that for a photo with no room (the tray) or a misfiled one. The target
must be a room entry in the same walk and the source a photo entry; the trigger refuses a version gap.

Firm lock: runtime has SELECT and INSERT only, with forced RLS (tenant plus a visible job) and a restrictive
`v2_practice_firm` policy copied from 2001's job-visibility pattern. No existing table, grant or policy changes.

The repository serializes filings per job with an advisory lock, checks the current version and the editor, and appends
`v2.walk.photo_filed` in the same transaction. An exact replay returns the stored receipt and appends nothing. Payloads
carry identifiers only, never room labels or photo content.

Photo originals: `app.v2_walk_photo_original` keeps the bytes of a walk photo (JPEG, PNG or WebP, at most 20 MB, with
its SHA-256), once per photo ID. A walk happens before the quote, and the evidence store's live-job guard
(`app.require_watchdog_live`) refuses uploads on a job that is not live, so walk photos cannot use `evidence_upload`. The
insert trigger refuses a photo that no `photo` walk entry on the same job names (`V2_WALK_PHOTO_NOT_NAMED`). Runtime has
SELECT and INSERT only, with forced RLS and the same restrictive `v2_practice_firm` policy: an original is never changed
or deleted. The repository replays an exact retry and refuses different bytes under the same photo ID. Its audit event
`v2.walk_photo.saved` carries IDs and the hash only.

Pilot limits: while originals live in Postgres, the save refuses a photo over 5 MB in pilot (20 MB in rehearsal;
`PHOTO_TOO_LARGE`), past 100 photos or 100 MB on a job (`JOB_PHOTO_LIMIT`), or past 500 MB of originals for a firm
(`FIRM_PHOTO_SPACE_FULL`). Sums run under forced RLS, so only the firm's own rows count, inside a per-tenant advisory
lock. Each refusal is audited as `v2.walk_photo.refused` (IDs and the reason) and nothing is stored. The phone shrinks
photos to 2048 px JPEG at 0.8 before sending. Moving walk photo originals to the object store is owed before sales open
(WALK-PHOTO-2, by 14 Jan).
