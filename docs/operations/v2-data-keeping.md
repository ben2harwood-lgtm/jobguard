# What JobGuard Ultimate keeps, and for how long (V2-DF-12)

Decided by Ben on 8 December 2026. The code copy of this schedule is `packages/core/src/v2-data-keeping.ts`. The
Work tab's "Keeping this job's records" card shows it to the builder.

## Keep periods

| Data | What it covers | Kept | Why |
|---|---|---|---|
| Job records | Quote, work plan, crew briefs, open questions and replies, measurements, materials, extras, hire, diary, photos | 6 years after the job ends; 12 years if the contract was signed as a deed | A claim about the work can be brought for 6 years, or 12 for a deed (Limitation Act 1980, sections 5 and 8) |
| Saved spoken words | The words the builder said or typed to make the quote, and the words said for an extra (`app.capture_source`, linked to extras through `app.v2_variation_capture`) | The same as the job records | Shows what was said if the quote is disputed |
| Accounting records | Invoices, stage invoices, payments, supplier bills | Under the firm's own accounting rules; not deleted with the job | HMRC and Companies House record-keeping |
| Backups | Copies of all of the above | Each backup is deleted 35 days after it is made | A deletion reaches backups when they expire. A restored backup must re-apply deletions before use |

A finish on site or close ends the job unless cancelled, resumed or reopened. The keep period starts on
the London date of the latest work event. No answer to the deed question means an ordinary contract.

The recording itself is never kept. On-phone speech never uploads audio (`audio_byte_length = 0`). Hosted speech
(practice only, switched off by default) holds the clip in memory for one call. A V2 quote made from on-phone
spoken notes prints: "This quote was made from the builder's spoken notes; the recording isn't kept."

## What this piece does

- The builder answers the deed question on the Work tab (`app.v2_job_keeping`, append-only).
- **Export:** "Download everything held about this job" returns one JSON file. It holds the keep status, the
  saved words (or a note that they were erased), and every job-bound table the firm can read. Sign-in material
  and link tokens are left out. Any table it could not read is listed under `notIncluded`.
- **Erase saved words:** once the keep period is over, the builder can erase the saved words
  (`app.v2_saved_words_erasure`). The database refuses before that date. The words are blanked and the hash
  stays. The same transaction removes frozen copies, review excerpts and the original proposal and line
  content. The proposal IDs remain so references from later records still work.
- **Daily sweep (DK-01)** runs at 02:15 UTC on the local V2 synthetic Graphile worker. It also clears
  proposal content left by earlier saved-word erasures. Shared sources are held. A failed job rolls back
  and Graphile can retry. Look for `v2_job_data.erase` in the tenant audit chain.

## Remaining work

- Applying the schedule to other job data such as diary entries, work plans and photos. DK-01 covers
  the proposal readings and saved words only. Confirmed commercial and accounting records are unchanged.
- Marking hosted-speech captures as spoken. They are saved as typed text today, so their quotes don't print the line.
- A deployed backup with the 35-day expiry. There is no deployed backup yet.

## Other companies that handle job data (sub-processors)

| Company | What it does | Data | In use |
|---|---|---|---|
| Cloudflare | Hosts the app. Runs hosted speech-to-text when it is switched on | Pages and requests; with hosted speech, the sound of the builder's voice for one call, held in memory and not stored | Yes |
| Anthropic | The AI cross-check of a spoken quote, only when the firm switches it on | The saved words of the quote being checked | No (off until Ben's go) |

Before real customers, confirm that Cloudflare's no-retention terms also cover the Deepgram Nova-3 partner
model, and put this list in the privacy notice.
