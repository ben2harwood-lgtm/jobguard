# 2357 · Quote, parties and live-switch routines check the firm, not just the tenant (RED: firm, V2-FL-SWEEP-2)

A late V2 migration (it runs after the closed bootstrap list, in number order). It does nothing unless both the
dedicated jobguard_v2_local database and the V2 firm policy on app.job exist, so ordinary databases are unchanged.

Practice firms share one backing tenant. The definer sweep's second group was probed with two practice firms, with
firm A's job as a draft with a saved review, an accepted job and a live job:

| Routine | Firm B on firm A's job, before 2357 | After |
| --- | --- | --- |
| `bind_job_parties` | bound parties onto the draft (with B's own claimed command); told an accepted job from a missing one | same as missing (`NOT_FOUND` P0002) |
| `switch_job_live_v3` | told the job from a missing one; took its row lock | same as missing (`NOT_FOUND` 42501) |
| `start_quote_from_review` | told the review from a missing one | same as missing (`REVIEW_REVISION_CONFLICT`) |
| `prepare_final_review_extra` | told the live job from a missing one; took its row lock | same as missing (`FORBIDDEN`) |
| `discard_draft_job` | same as missing (stops at its authorization); job looked up by tenant only | firm rule before the job lookup (`DISCARD_DRAFT_REFUSED`) |
| `record_quote_disposition` (12 args) | same as missing; locked the job by tenant only, then went on | a hidden or missing job stops at the lock (`NOT_FOUND` 42501) |
| `record_builder_attested_acceptance` (16 args) | as above | as above |
| `mon3_lock_activation` | same as missing; locked the job by tenant only | the lock skips another firm's job |

Every app caller checks the firm first (the parties repository checks the practice-owned job; quote, activation and
close-out applications use the practice job check), so no route reached them; this is the database's own second lock.

- Each routine keeps its current definition (read with `pg_get_functiondef`), owner, settings and grants; one lookup
  gains `app.v2_job_hidden` (2106's app.job firm rule). Runtime can't call it (2320); these definers are owned by
  `jobguard_migration`, which can.
- The two LP3 wrappers used to carry on past a missing job to their authorization check. A hidden job now stops at the
  lock, so a missing one does too (`NOT_FOUND`), which keeps the two alike for any input.
- If an anchor line has changed, the migration stops (`V2_FL_SWEEP_2_ANCHOR_CHANGED`). A routine that already carries
  the line is left alone, so the file is safe to run twice.
- Out of scope, unchanged: every `xa_*` routine and `extra_duplicate_*`, `store_extra_pack_artifact` refuse in the V2
  database before any lookup (they run only in jobguard_synthetic_demo; contractor paths). `adopt_in_flight_job` creates
  a job and needs an exact authorization; it answers firm B the same as a missing id.

Proof (seed, FL-SWEEP-2 checks): the parties and lookup checks fail on v2/main without 2357 and pass with it.
