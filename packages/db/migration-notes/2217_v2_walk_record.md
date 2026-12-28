# 2217 · V2 walk session record

The checked V2 bootstrap applies this migration after 2001. The shared runner
leaves databases without both the V2 name and the firm policy untouched.

No backfill is needed. A job starts with no walk.

`app.v2_walk_session` holds one phone walk-round of a job: who started it, the
phone's claimed start time and the server's receipt time.

`app.v2_walk_entry` holds append-only revisions of the walk's numbered
entries: a room, a note segment, a stated measurement with its unit, or a
photo. The phone numbers each entry in the order it captured it. A note,
measurement or photo is filed under the room entry with the nearest lower
number, worked out on read. Device time and photo metadata never choose the
room, so entries that arrive out of order or carry identical or wrong device
times still land in the right room. An entry after a missing number reads as
"waiting" until the gap arrives.

Each revision keeps three times apart: the phone's claimed capture time, the
server's receipt time (set by the database), and, for a photo, the final
verification of its bytes, which stays on `app.evidence_upload` and is read
live, never copied. A device time more than five minutes from the server's
receipt time is flagged on read.

Every revision records the verified person, job, expected version and a
command identity. An exact retry replays the first result; the same identity
with different content is refused. A revision whose expected version is not
the latest is refused. A revision keeps its entry's kind and photo.

A photo must be an evidence upload of the same job. A trigger refuses a photo
from another job of the same firm or from another firm, and a photo is filed in
one entry only. Stated measurements stay on the walk entry; feeding them into
the d1 measurement record is a later piece. No audio is stored.

`app.v2_walk_editor(text)` resolves the signed-in person's membership from
their verified linked credential and bound firm, like the work-plan editor in
2003, under its own name so this piece does not depend on chunk C.

Runtime can only read and append rows of visible jobs; it has no update,
delete or truncate. Composite foreign keys bind every entry to its firm, job
and session, and every photo to an upload in the same firm.

Correct the schema with a later V2 migration if needed. To rehearse the
previous branch, keep its database in a separate checkout with separate state.

Repair (Lane C P2, 25 Nov): a photo entry may be filed before its evidence
upload begins. A second guard, `app.v2_walk_photo_upload_guard`, is a BEFORE
INSERT trigger on `app.evidence_upload` that refuses an upload whose ID a walk
already filed on a different job, in any firm of the tenant. It is SECURITY
DEFINER, owned by jobguard_migration, and reads walk photo entries through one
narrow read-only policy (`v2_walk_entry_photo_guard`: SELECT, photo rows only,
for jobguard_migration). The trigger is enabled ALWAYS, so no writer skips it.
Both guards take the same per-photo transaction advisory lock before checking,
so concurrent inserts in either order serialize and the second sees the first.
A pending upload on the walk's own job is unaffected.

Firm lock (FL-1 rule): both walk tables carry a restrictive `v2_practice_firm`
policy for jobguard_runtime, so a walk row is visible or writable only while its
job (tenant_id, job_id) is visible to the firm. The V2 bootstrap loads this
migration after 2047_v2_firm_lock_core, and `tools/v2/firm-lock/FL-B1A.checks.mjs`
proves firm B can't see firm A's walk rows.

Renumbered 2028 -> 2062 -> 2073 above v2/main and the open V2 slices (2062 is G4 in the V2 migration register).

The cross-job upload check for a new photo entry runs in its own definer trigger
(`v2_walk_entry_upload_guard`, enabled ALWAYS, reads evidence_upload only), so an
upload another firm of the tenant made first is still seen and refused.
Renumbered 2073 -> 2160 on 6 Dec 2026 (register; planner Q118), rebuilt fresh on v2/main with B1B.
Renumbered 2160 -> 2186 on 7 Dec 2026 after K8 (2176) landed on v2/main. SQL bytes unchanged.

Renumbered 2186 -> 2210 on 8 Dec 2026 after FL-2 (2189) landed on v2/main (register next free; 2208 went to F1). SQL bytes unchanged.
Renumbered 2210 -> 2217 on 9 Dec 2026 after DF-7 (2212) landed on v2/main (register next free). SQL bytes unchanged.
