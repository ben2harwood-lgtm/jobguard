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

"The job ends" means the server time of the job's latest close (`app.job_work_state_event` kind `closed`, with
no later `reopened`), taken as a London date. No answer to the deed question means an ordinary contract.

The recording itself is never kept. On-phone speech never uploads audio (`audio_byte_length = 0`). Hosted speech
(practice only, switched off by default) holds the clip in memory for one call. Hosted transcripts use the existing
`audio` source kind with zero stored audio bytes and `hosted_transcript_v1` metadata. The draft and export
identify them as `hosted_transcript`. A V2 quote made from either kind of spoken notes prints "This quote was made from the builder's spoken notes; the recording isn't kept."

## What this piece does

- The builder answers the deed question on the Work tab (`app.v2_job_keeping`, append-only).
- **Export:** "Download everything held about this job" returns one JSON file. It holds the keep status, the
  saved words (or a note that they were erased), and every job-bound table the firm can read. Sign-in material
  and link tokens are filtered by field name and recognisable values, including nested records and saved words.
  Any table it could not read is listed under `notIncluded`. The export allows up to 5,000 rows per table and
  10 MiB of data. Larger requests return a plain message without downloading a partial file.
- **Erase saved words:** once the keep period is over, the builder can erase the saved words
  (`app.v2_saved_words_erasure`). The database refuses before that date. The words are blanked and the hash
  stays.

## Not yet done (next piece)

- Deleting the job's other records when the keep period is over, including the quote reading made from the
  saved words (`app.job_record_proposal`), and a scheduled sweep so nobody has to press.
- A deployed backup with the 35-day expiry. There is no deployed backup yet.

## Other companies that handle job data (sub-processors)

| Company | What it does | Data | In use |
|---|---|---|---|
| Cloudflare | Hosts the app. Runs hosted speech-to-text when it is switched on | Pages and requests; with hosted speech, the sound of the builder's voice for one call, held in memory and not stored | Yes |
| Anthropic | The AI cross-check of a spoken quote, only when the firm switches it on | The saved words of the quote being checked | No (off until Ben's go) |

Before real customers, confirm that Cloudflare's no-retention terms also cover the Deepgram Nova-3 partner
model, and put this list in the privacy notice.
