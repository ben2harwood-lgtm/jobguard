# Conversational quote testing, 2 December 2026

Smaller ChatGPT assistants authored eight sets of 60 fictional dictations. A separate review checked what each speaker actually authorised before the first replay. The 480 texts were distinct after normalisation and matched none of the 2,877 earlier texts indexed. The 826 extra text inputs deliberately vary punctuation or how pounds are spoken. They are variants of those conversations. The 48 recordings come from 24 of the same scripts.

The previous draft was GitHub commit `4ba081f1`. The fixers could inspect 384 discovery cases. The first blind check on the other 96 was frozen before its failures were released to the team. Four confirmed pricing errors then became regression cases. A second independent author supplied 18 further scripts, with work anchors and expectations checked before scoring. One of these exposed a £3,600 listing charged to the wrong job. Follow-up testing used the same inputs to verify the repair. The final rows include these known fixes.

## What the capture application produced

| Stage and input | Exact work and price | Asks for clarification | Price or attribution flagged | Missing clarification | Missing work row |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous draft, all 480 | 31 | 276 | 56 | 91 | 26 |
| First candidate, all 480 | 128 | 262 | 27 | 48 | 15 |
| Current draft, all 480 | 124 | 265 | 24 | 52 | 15 |
| Previous draft, held-out 96 | 6 | 54 | 9 | 17 | 10 |
| First blind check, held-out 96 | 14 | 53 | 9 | 13 | 7 |
| Current draft, same 96 rechecked | 14 | 56 | 5 | 14 | 7 |
| Fresh blind check, 18 | 1 | 14 | 1 | 2 | 0 |
| Current draft, same 18 rechecked | 1 | 14 | 0 | 3 | 0 |
| Current draft, 480 punctuation variants | 99 | 300 | 16 | 56 | 9 |
| Current draft, 346 spoken-money variants | 77 | 220 | 21 | 23 | 5 |
| Current draft, 24 clean recordings | 2 | 8 | 3 | 0 | 11 |
| Current draft, 24 noisy recordings | 2 | 6 | 2 | 0 | 14 |

Both the capture gateway and contextual reader ran locally. The [case scorecard](./scores.csv) gives their separate verdicts, prohibited amounts in pence and room observations for every case and variation. The oracle counts an intentionally unpriced job as exact if it has the expected row and question. Its “asks” verdict can include surplus open rows. “Missing work” can include a fragment that no longer identifies the job. The [verification record](./verification.json) pins input hashes, tested reader fingerprints, and historical case counts for the next webhook. A room mismatch is recorded separately from the oracle's work-and-price verdict. Room comparisons rely on the work anchor being present. A missing work anchor can also conceal a wrong room.

## What the money flags meant

A second reader compared every flagged authored capture against the speaker's words and traced every previously confirmed charge error. The baseline had 24 clear charge or scope errors, 22 instances where a valid amount landed on an incomplete work description, and 10 flags caused by a literal anchor, a plausible scoped total or ambiguity. The first blind evaluation still had four of the 24 clear errors. The [price review](./price-review.csv) describes each decision, including changes that only made a line safe to review.

On the current draft, none of the 24 original confirmed charge errors reappeared. Among the 24 remaining automatic flags on authored capture, 16 attached a valid amount to an incomplete work description, six were legitimate review offers and two were anchor mismatches. Across the 24 original errors, six now have the intended prices and rooms, two are correctly unpriced, and twelve still have open or partial work. The other four have two plausible offers, one detached valid amount and one correct price with a room assignment lost. This review covered the flagged outputs and the known failures.

- `room-001` keeps the £185 kitchen tap and £120 bathroom shower in their rooms and leaves the customer's old £210 quote open.
- `field-013` assigns £76 to the roller-shutter limit switch, keeps guide tightening as a separate unpriced action, and asks for its price.
- `rate-013` previously added £330 for three units to the spoken £330 recap. The duplicate is gone. The draft asks the builder to confirm the quantity, rate and total.
- `change-053` and `change-056` keep corroborated revisions open. The old supply-only price and superseded plaster quantity can no longer enter the quote as fixed charges. `source-037` holds the insurer's £450 allowance. `room-057` preserves the two current prices and holds the £100 from elsewhere.
- `blind2-001` previously charged £3,600 for a garden makeover the builder explicitly excluded. The current quote charges £736 for eight fence panels at £92 each and leaves shed removal open.

The fresh 18 include an accepted front-path revision (`blind2-016`). The contextual reader formerly left £840 visible as a unit rate. Both readers now hold the superseded amount while the builder confirms the revised scope. In `blind2-001`, removing all punctuation also keeps the external £3,600 out of the draft.

## Where conversation remains difficult

| Speech family (60 each) | Previous exact | First candidate exact | Current draft exact |
| --- | ---: | ---: | ---: |
| changes | 4 | 7 | 7 |
| field | 0 | 23 | 19 |
| freeform | 0 | 3 | 3 |
| offers | 4 | 35 | 35 |
| rates | 2 | 2 | 2 |
| rooms | 1 | 1 | 1 |
| sources | 20 | 20 | 20 |
| walkthrough | 0 | 37 | 37 |

Freeform job stories and switching rooms remain difficult. `free-001` puts £260 on “hang it back on” without identifying the gate-post work that the money covers. A valid number can still be attached to an incomplete description. Each source is synthetic. These deliberately difficult cases do not estimate accuracy on real sites. Across the 480 authored cases, the capture gateway and contextual reader had zero refusals or crashes. The capture room check flagged 79 inputs on the previous draft and 63 on this one. Counts include literal room-name mismatches.

Offline Vosk heard different words on 21 of 24 clean/noisy pairs. Word errors were 213/732 clean (29.1%) and 233/732 with added noise (31.8%). One of the four synthetic voices contributed disproportionately. In the [independent audio review](./audio-review.csv), noisy `offer-046` lost the hedge work. Capture asked where £105 belonged. The contextual reader initially kept £105 on an unintelligible fragment even though the heard words said “aren’t one hundred and five pounds”. Both readers now hold it, and the missing hedge work still needs to be restated. In `field-003` the £32 survived recognition but its work description was garbled. The [recognised transcripts](./audio-transcripts.json) include the exact words fed to the reader, the spoken reference, voice, noise settings and PCM hash. A phone-sized Chromium test uses a synthetic microphone. The campaign did not measure physical phones or human voices.

## Checks against earlier work

An independent reviewer ran another 144 targeted probes through both readers. In F18, F19 and F20, excluding the lock now holds £125 while keeping the £90 latch. In A05 and A06, the independent wall price of £190 survives a gate-price correction. In the final sweep, these and the conditional lock cases were checked for detached prices as well as line and job totals. A count such as “the first two latches” can still leave £90 on a detached recap; the reader needs help deciding whether it is a rate or the price for both.

The original 304 returned 284 exact and 20 clarifications, including all 101 named-price recaps with the exact price and expected row count. The earlier 23- and 12-input batches returned 10 exact and 25 clarifications collectively. The separate 1,555-case #1160 replay retained its prior verdict for every ID, including the three unpunctuated withdrawals `J-flat-138`, `J-flat-147` and `J-flat-150`. In each, the valid £1,250 stays priced and the withdrawn £85 stays out. Two historical missing questions remain, `J-flat-186` and `K-demo-003`.

Three PostgreSQL journeys passed through confirmation and reopening. A reverse recap retained £410 net, a withdrawal retained £305 net, and a rail in the hall and a handle in the bathroom retained £80 and £90 in their respective rooms (£204 including VAT). The 360 × 800 Chromium microphone test passed on the first attempt at the final reader. It heard “six new doors”, kept their price open until the builder entered £50 each, and reopened the £900 net quote. On an earlier build, the same microphone test heard “six new board” once and passed on an unchanged retry.

The full local AI suite had 16,791 passes and 267 declared expected failures. The core suite had 5,009 passes. Both seeded 2,000-case saved-total runs produced only exact results or clarification requests.

## Reproduce locally

From the repo root, first import and build the pinned #1160 oracle in a disposable checkout using the [parent instructions](../README.md#reproduction). To compare against the previous GitHub revision, retain the campaign files from this draft and pass the path of the built previous checkout as the first argument. Files written in `/tmp` contain full rows, cited positions, review offers, room flags, and questions for inspection.

```sh
campaign=docs/testing/spoken-quote-hardening/voice-attribution-check/conversation
node "$campaign/replay.mjs" . "$campaign/cases.jsonl" /tmp/conversation-results.jsonl
node "$campaign/replay.mjs" . "$campaign/cases.jsonl" /tmp/conversation-audio.jsonl "$campaign/audio-transcripts.json"
node "$campaign/replay.mjs" . "$campaign/followup-holdout.jsonl" /tmp/conversation-followup.jsonl
```

For the audio recordings FFmpeg 7.1.5 used the Flite voices awb, rms, slt and kal16 at 16 kHz, mono s16le, with 0.25 s trailing silence. Each noisy version uses the same clean waveform plus seeded uniform white noise of amplitude 0.006, with mix normalization off. Chromium fed the bundled Vosk small English-US 0.15 worker chunks of 4,096 samples and two final seconds of silence. All inputs and outcomes were generated locally, with no paid service or site traffic.
