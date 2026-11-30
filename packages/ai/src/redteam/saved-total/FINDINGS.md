# SQ-1000 findings

Saved total = the rows `extractCaptureFixture` returns (capture parser behind the gateway's schema and citation checks), each row quantity x unit price; offered prices = the room and whole-job prices Reader A gives the review, checked by amount and scope.

## Now: `codex/sandbox/rt-fix-21` at 663c3fa0 (#1156, RT-FIX-21 repair 3)

| Run | Cases | Exact | Asks | Money wrong | Crash |
| --- | ---: | ---: | ---: | ---: | ---: |
| Corpus | 1,553 | 794 (51.1%) | 752 (48.4%) | 7 (0.5%) | 0 |
| Plain fuzz (seed 20261130) | 2,000 | 875 | 1,119 | 0 | 6 |
| Hostile fuzz (distractor sentences) | 2,000 | 283 | 1,717 | 0 | 0 |

Still open:

| Finding | Sev | Cases | What goes wrong |
| --- | --- | ---: | --- |
| SQK-07 | P0 | 3 | "Lay a new carpet for £300. I'm not going to fit a new front door for one hundred and fifty pounds." saves £300 + £150. "I'm not going to" is the one negation form left. |
| SQK-09 | P1 | 4 | A compound count with no "each", "Fit twenty one radiators at thirty five pounds", saves £35 for the whole line WITHOUT the "kept as the price for the whole line" question that "Fit two sockets at £50" gets. Same for "twenty five windows". |
| SQK-12 | P1 | 6 fuzz | Capture crashes (TypeError at capture-fixture-parser.ts:858, "Cannot read properties of null (reading 'value')") on unpunctuated room-led speech with an "each" line followed by another job: "Loft fit seven sockets at £85 each fit a new front door that's £110". In the app this is a failed capture, not a saved total. |

Reader A (`readSpokenJob` rows, quantity x price by its price basis), same families, report only (Reader A rows are not saved):
- "Replace the skirting boards, with VAT it comes to £360." prices £360 (capture now leaves it open).
- "Paint the walls for £360. All prices include VAT." prices £360.
- "I'm not going to fit a new front door for £150." prices £150, alone or after another job.
- "N things at £X" with no "each" keeps £X as the line price (same policy as capture, without capture's question).

Fixed by repair 3 (were open at d40a272c): SQK-01 grouped amount before "all in", SQK-02 paid and deposits as lines, SQK-03 said totals as lines, SQK-04/FZ-1 run-on room heading dropping the first job, SQK-05 VAT-included spellings, SQK-06 "Ignore that" and "cancel the first one", SQK-07 other negation forms, SQK-08, SQK-10, FZ-2 "Leave the X, that would be £350", FZ-3 payments in any position.

## What still asks instead of pricing (safe, but the builder types the price)

- Amounts with no currency word: "for 150", "for six hundred".
- Colloquial amounts: "two fifty", "twelve fifty quid".
- "two grand", "£2k", "1.5 grand".
- Day rates: "three days at £250 a day" (24 of 24 ask).
- Every spoken correction ("no, make that £350") and cancellation asks, by design.
- Chatty speech with a filler opening ("So, um, ...") mostly asks (71 of 76).
- "about", "roughly", "up to" a price, and anything said including VAT.

## History

- 30 Nov, 17c72234: 146 of 1,553 money wrong (first run, before the desktop-review oracle repairs).
- 30 Nov, d40a272c: 124 of 1,553 money wrong; plain fuzz 14, hostile fuzz 434.
- 30 Nov, 663c3fa0: 7 of 1,553; plain fuzz 0 money wrong but 6 crashes; hostile fuzz 0. Oracle tightened after the desktop Codex review at 33d37820 (crash verdict, dropped jobs, scoped offers, existing reader policies).
