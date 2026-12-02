# Spoken quote itemisation and price attribution, 2 December 2026

The cases use fictional work and prices. An exact result requires the expected outcome for the named work, including a targeted question when its price was explicitly uncertain. An open result means the builder still has something to resolve. The targeted samples measure these specific behaviours and cannot establish a real-world success rate.

See the [480 conversational dictations, held-out results and audio checks](./conversation/README.md) for the subsequent campaign.

## Second pass on the same draft

The before column uses the previous draft, `3c56ea52`. Both capture readers ran on the same inputs before and after the fixes. The verdict comes from the #1160 saved-total oracle. A separate check flags prohibited amounts on the contextual reader. The source fingerprints, counts and five recogniser outputs are in [the result record](./round-two-results.json).

| Synthetic dictations | Previous draft | Updated draft |
| --- | --- | --- |
| 153 current quotes with another price in the conversation | 150 asked, 3 wrong | 133 exact, 20 asked |
| 101 named price lists and recaps | 101 asked | 101 exact |
| 50 straightforward current-price controls | 50 exact | 50 exact |
| 23 new transcripts, including five deliberately flattened versions | 20 asked, 3 wrong | 5 exact, 18 asked |
| 12 more independently generated transcripts | 2 exact, 9 asked, 1 wrong. The contextual reader also retained two prohibited prices. | 5 exact, 7 asked. Both readers held every prohibited price. |

The 35 new transcripts cover 30 normalised forms. Smaller models supplied fictional speech. Expected works, fixed amounts, prohibited figures and legitimate questions were checked independently of the reader before scoring. Newly discovered failures became regression inputs during this pass. These final numbers measure performance on the known examples. They particularly favour structured recaps over unrehearsed speech.

A price now stays with its named repair, an exact repeated instruction can keep somebody else’s figure in the notes, and an explicit recap can cite a separate rate for each original action. The original six-action kitchen and hallway example again retained the three actions in each room and asked what the detached reference meant. In the six conversational examples from the first pass, three now have the intended sole price (£195, £85 and £125). Three still hold the price for review.

**Recorded audio.** Five synthetic recordings ran in headless Chromium through the repository’s local Vosk worker and `vosk-model-small-en-us` 0.15. One used `apps/web/e2e/fixtures/spoken-quote-real.wav`. The other four used the scripts and voices in the result record. FFmpeg 7.1.5 with the Flite filter produced mono 16 kHz signed 16-bit PCM. Each synthetic file can be reproduced with the command below, supplying the named voice and a UTF-8 script file. The worker received 4,096-sample chunks followed by two seconds of silence. The record includes each input checksum.

```sh
ffmpeg -f lavfi -i "flite=textfile=script.txt:voice=awb" -ar 16000 -ac 1 -f s16le output.pcm
```

- “The gutter repair is one hundred and ten pounds” produced one £110 named line in both readers.
- Another builder’s £200 and the builder’s £80 for the garden tap produced one £80 work line. The other figure remains review context.
- The recogniser heard “we are not going to” as “we have not going to”. Both readers held the withdrawn £85. The capture gateway left the whole damaged passage open, and the contextual reader still attached £1,200 to the misheard patio description.
- The recogniser damaged both “letter plate” and “sash cord”. The typed version bound both prices correctly. Both readers left the damaged audio version open.
- The original audio control retained the £400 and £200 charges, and kept the six doors available for pricing.

**Saved quotes.** Two synthetic application journeys used migrated PostgreSQL. A reversed recap kept two separate source-backed actions after retry, review, confirmation and reopening (£125 for the shower screen, £285 for the towel rail, £492 including VAT). A second reopened at £366 including VAT with the withdrawn £85 held in review. Both ran against synthetic practice sessions.

**Historical regression coverage.** On the 1,555-case saved-total corpus, 931 matched exactly and 622 requested clarification. Two previously tracked missing questions remain in #1160. J-flat-186 misses the second basin, and K-demo-003 leaves the hallway walls unpriced without asking. All three historical £85 withdrawal cases passed. A separate pair of 2,000-case seeded runs produced only exact results or clarifications.

The unmodified `SPOKEN-QUOTE-REAL.spec.ts` also passed on a locally built, phone-width Chromium instance (360 × 800). It used the pinned recording as microphone input, transcribed three items, left the six doors unpriced, accepted a builder-entered £50 per door, and reopened the resulting £900 net quote. It verified that audio stayed on the device. This does not measure dictation accuracy with a physical phone or site noise.

## First pass on the integration and preview branches

The integration base (PR #1132, `74bb80bd`) and preview source (PR #1061, `ea8e5323`) produced the same outputs on the 304 transcripts. The checker is the existing SQ-1000 oracle from PR #1160 at `579b854b`. Two smaller models supplied scenario seeds. Labels were checked separately before running the reader. The committed inputs include 16 authored/adapted transcripts plus 288 controlled variations across work names, amounts, competing prices, price order and punctuation. The 304 exact texts represent 160 forms after normalising case and punctuation. None matches the 2,681 indexed normalised texts in the checked-in red-team, spoken-understanding and saved-total JSON fixtures. This is targeted fault-finding, not a representative accuracy estimate.

| Input | Cases | Before | With the candidate |
| --- | ---: | --- | --- |
| Another person's figure, customer-supplied items or a historical price | 153 | 78 ask, 75 fail the work/price check. Of these, 74 place a forbidden amount. | 150 ask, 3 fail the work/price check. Zero forbidden amounts. |
| Explicit named price lists and recaps | 101 | 77 ask, 24 refused at the capture gateway. | 101 produce a draft with open rows. |
| Direct current-price controls | 50 | 50 exact. | 50 exact. |

The per-case file specifies expected line totals and prohibited figures in integer pence. An “asks” result permits unpriced and surplus rows. It does not establish good itemisation. In particular, 48 of the 101 recap cases still produce more rows than named work.

## Reproduction

Use a disposable checkout of the reader revision you want to test. Retain this folder separately if that revision predates it. Install Node 24 and the project's pinned pnpm. In the root of the checkout, bring in the existing oracle if it is not already present. Commit `579b854b78778614d81e6c54bd43c5638b9db937` is available from PR #1160. Keep the borrowed files out of changes to the product branch.

```sh
git fetch --depth=1 origin 579b854b78778614d81e6c54bd43c5638b9db937
git archive 579b854b78778614d81e6c54bd43c5638b9db937 packages/ai/src/redteam/saved-total | tar -x
corepack pnpm --filter @jobguard/ai... install --frozen-lockfile --ignore-scripts
corepack pnpm --filter @jobguard/core build
corepack pnpm --filter @jobguard/ai build
node /path/to/voice-attribution-check/run.mjs . /tmp/spoken-quote-results.json
node /path/to/voice-attribution-check/run.mjs . /tmp/spoken-quote-round-two.json /path/to/voice-attribution-check/round-two.jsonl
node /path/to/voice-attribution-check/run.mjs . /tmp/spoken-quote-holdout.json /path/to/voice-attribution-check/final-holdout.jsonl
```

The script returns observations for investigation, including questions, cited row positions and held or incorrect amounts. The lane file `config/lanes/spoken-quote-reference-prices.json` lists the focused regression tests. An incoming JSONL file is checked against the existing oracle and all committed batches. The output includes the IDs skipped as duplicates. Within a batch, deliberate punctuation variants run separately and share a normalised-form count. For future batches, look up both normalised input and the behaviour already covered by its template. Re-run a known failure to verify a fix; count it separately from discovery.

## Findings at the first hardening head, 3c56ea52

- **Recaps still need matching.** “Fit the shower screen and replace the towel rail. The towel rail is £285. The shower screen is £125.” can create the two work rows and two additional price rows. Expected: two rows with a single price each, or a targeted question when the match is uncertain.
- **“Repair” can split a noun phrase.** In cases 0002, 0006 and 0009, the current amount sits on a fragment such as “repair is”. The amount itself is correct. The matching rule fails because the priced line does not identify the fence, roof or boiler.
- **Independent unseen speech.** A fourth small model supplied six additional compound or conversational examples after the proposed rules were written. On these examples no unsupported sum was fixed, but neither was any of the six current amounts. This check was limited to whether any price was placed. It does not count a guessed action or a generic question as successful itemisation.
- **Previously covered omitted work.** Running the complete saved-total suite from #1160 against the untouched #1132 base and the candidate reproduces J-flat-138, J-flat-147 and J-flat-150. In these unpunctuated quotes, the reader can price £85 of explicitly withdrawn work. Keep those IDs in #1160's existing suite; do not create duplicate fixtures here.
- **Input coverage.** The candidate recognises a limited set of reported-price constructions. A reference amount left open can still appear as a work row. A model-generated proposal about somebody else's quote is not a verified estimate of real-world error frequency.
