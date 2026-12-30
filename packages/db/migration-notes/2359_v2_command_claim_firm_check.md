# 2359 · A command never names another firm's job (RED: firm, V2-CMD-CLAIM)

A late V2 migration (it runs after the closed bootstrap list, in number order). It does nothing unless both the
dedicated jobguard_v2_local database and the V2 firm policy on app.job exist, so ordinary databases are unchanged.

`app.begin_command` is the runtime-callable definer every command writer calls first. It checked the tenant, the actor,
the membership and the command type, but not the firm, so a command could be claimed naming another practice firm's job.
Every app caller checks the firm first, so no route reached it; this is the database's own second lock, from the
definer sweep after FL-SWEEP-2 (2357).

| Caller and subject | Before 2359 | After |
| --- | --- | --- |
| a firm, its own job | claimed | claimed |
| a firm, another firm's job | claimed | refused (`FORBIDDEN` 42501) |
| a firm, a job that doesn't exist yet | claimed | claimed (unchanged) |
| any other subject type | unchanged | unchanged |

- One line is added after the actor and membership checks, using app.job's firm rule (`app.v2_job_hidden`, 2106).
  The routine keeps its definition (read with `pg_get_functiondef`), owner (`jobguard_command_writer`), settings and
  grants. If the anchor line has changed, the migration stops (`V2_CMD_CLAIM_ANCHOR_CHANGED`); once the line is in,
  a second run changes nothing.
- The owner gains EXECUTE on `app.v2_job_hidden`. `jobguard_command_writer` has no members, so runtime does not get
  the helper back (2320 removed it); the migration refuses to run (`V2_CMD_CLAIM_WRITER_HAS_MEMBERS`) if that changes.
- A missing job still claims, because writers that create a job claim its command first. So another firm's job and a
  missing one answer differently here; the job id is a random UUID the caller would already need to hold.

Rollback: forward fix preferred; rerunning the routine's last full definition (0724) removes the line.
