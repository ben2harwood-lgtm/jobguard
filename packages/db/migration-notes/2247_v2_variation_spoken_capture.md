# 2247 · Q144 DF-13 spoken words kept for Ultimate extras (RED)

V2 bootstrap applies this after E8 (2230). Like the other V2 migrations, it does nothing unless both the dedicated
jobguard_v2_local database and the V2 firm policy exist. Ordinary fresh or upgraded databases gain no table, policy,
function change or grant; the purchase-order audit suite asserts this. There is no backfill.

Ultimate's "Record changed work" form offers the quote's on-device dictation. The words said are kept as an ordinary
`app.capture_source` row of kind `browser_local_transcript` (0022's no-audio check: audio_byte_length 0 and the
on-device acquisition metadata). The new `app.v2_variation_capture` row links that source to the extra. The extra
itself is unchanged: `app.variation` keeps capture_kind `text` and the typed or edited description, so the shared
variation table, final accounts, evidence packs and `extra_origin`'s capture hash are untouched. Nothing is priced from
the words; the builder still types the price.

Firm lock: the link carries tenant_id and job_id, with composite foreign keys to the job, the extra and the source. It
has FORCE RLS, a runtime policy through a visible job and the restrictive `v2_practice_firm` policy. Runtime may only
SELECT and INSERT it. One source has one owner: the link's source is UNIQUE, a source a quote proposal already claims
can't be linked, and a linked source can't be claimed by a proposal (both checks share 2106's per-source advisory
lock). 2106's `v2_capture_source_claimed`, `v2_capture_source_hidden_claim` and capture_source `v2_practice_firm`
policy now count the link as a claim, so a firm reads an extra's words only through its own visible job.

Retention: the words live in `app.capture_source`, so DF-12 (2238) covers them: they are kept for 6 years after the
job ends, or 12 for a contract signed as a deed, then the builder can erase them. 2247 redefines 2238's
`v2_saved_words_source_shared` and `v2_saved_words_erasure_check` so they also follow the link, and the data-keeping
repository's erase list, export and count read proposals and links together. Erased words read back empty and are not
shown. Quote lines and extra descriptions the builder kept are job records and stay.

Order: the bootstrap runs 2238 then 2247. Re-running 2106 or 2238 alone would put back their older functions (2106's
claim checks, 2238's erase checks), which ignore the link; so any re-run of 2106 or 2238 must re-run 2247 after it. The
seed tests (Q89 for 2106, FL-DF12 for 2238) do exactly that and pin the result.

Correction strategy: forward-fix through a separately allocated migration. Never rewrite a link.
