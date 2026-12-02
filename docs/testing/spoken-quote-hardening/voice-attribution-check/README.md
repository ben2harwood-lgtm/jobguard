# Spoken quote itemisation and price attribution, 2 December 2026

Run on synthetic text at the local capture gateway and the deterministic room reader. Every amount below is a proposed draft figure. The batch does not exercise a microphone, a customer send, database persistence or a hosted speech model.

## Results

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
```

The script returns observations for investigation, including questions, cited row positions and held or incorrect amounts. The regression gate on the patch is `packages/ai/src/redteam/spoken-quote-reference-prices.test.ts`. For future batches, look up both normalised input and the behaviour already covered by its template. Re-run a known failure to verify a fix; count it separately from discovery.

## Open findings

- **Recaps still need matching.** “Fit the shower screen and replace the towel rail. The towel rail is £285. The shower screen is £125.” can create the two work rows and two additional price rows. Expected: two rows with a single price each, or a targeted question when the match is uncertain.
- **“Repair” can split a noun phrase.** In cases 0002, 0006 and 0009, the current amount sits on a fragment such as “repair is”. The amount itself is correct. The matching rule fails because the priced line does not identify the fence, roof or boiler.
- **Independent unseen speech.** A fourth small model supplied six additional compound or conversational examples after the proposed rules were written. On these examples no unsupported sum was fixed, but neither was any of the six current amounts. This check was limited to whether any price was placed. It does not count a guessed action or a generic question as successful itemisation.
- **Previously covered omitted work.** Running the complete saved-total suite from #1160 against the untouched #1132 base and the candidate reproduces J-flat-138, J-flat-147 and J-flat-150. In these unpunctuated quotes, the reader can price £85 of explicitly withdrawn work. Keep those IDs in #1160's existing suite; do not create duplicate fixtures here.
- **Input coverage.** The candidate recognises a limited set of reported-price constructions. A reference amount left open can still appear as a work row. A model-generated proposal about somebody else's quote is not a verified estimate of real-world error frequency.
