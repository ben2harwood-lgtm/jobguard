# SQ-1000: 1,000+ ways to say a quote

The money rule: the saved total is the said total, or the reader leaves the price open and asks. A saved total that differs from what was said is never acceptable.

- `cases.ts` builds the corpus (seeded and deterministic); `cases.v1.json` is the committed copy for other tools.
- `oracle.ts` reads each transcript the way the review screen will (capture rows, quantity x unit price, offered room and whole-job prices) and gives a verdict: exact, asks, lost, refused (only where a case expects it), refused-unexpectedly, wrong, offered-wrong or crash. Cases with two or more lines name one word of each line's work (`works`); a saved row only matches the line whose work it names.
- `saved-total.test.ts` fails on any NEW money fault. Known faults sit in `baseline.v1.json` with their finding id and exact reasons (see `FINDINGS.md`); when one is fixed the run prints "Now safe" so it can be removed.
- `fuzz.test.ts` runs 2,000 seeded random quotes (room headings, filler, joiners, lower case, lost punctuation) and 2,000 "hostile" ones (the same plus a spoken distractor: times, payments, negated work, sizes), and pins each known fault, by case id and reasons, in `fuzz-baseline.v1.json`.

Run: `pnpm --filter @jobguard/ai exec vitest run src/redteam/saved-total`. Refresh after a reader fix: add `SQ1000_UPDATE=1`. Full report: `SQ1000_REPORT=/abs/path.json`. More fuzz: `SQ1000_FUZZ_RUNS=20000` (a plain whole number; anything else stops the run) (baseline applies only to the default seed and run count).
