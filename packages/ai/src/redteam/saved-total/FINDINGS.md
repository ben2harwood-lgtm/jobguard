# SQ-1000 findings

Saved total = the rows `extractCaptureFixture` returns (capture parser behind the gateway's schema and citation checks), each row quantity x unit price; offered prices = the room and whole-job prices Reader A gives the review, checked by amount and scope.

## Now: `codex/sandbox/rt-fix-21` at f239448e (#1156, RT-FIX-21 repair 3 + SQK-12 fix, RT-FIX-24 merged)

| Run | Cases | Exact | Asks | Money wrong | Crash |
| --- | ---: | ---: | ---: | ---: | ---: |
| Corpus | 1,553 | 823 (53.0%) | 723 (46.6%) | 7 (0.5%) | 0 |
| Plain fuzz (seed 20261130) | 2,000 | 893 | 1,107 | 0 | 0 |
| Hostile fuzz (distractor sentences) | 2,000 | 286 | 1,713 | 1 | 0 |

Oracle as of the desktop review at c0f89a7b: a saved row matches a job only when its description names that job's work (`works`), so a said total or swapped prices never pass; offers never stand in for a missing row; each missing job needs its own open row or question; a price kept with no quantity counts as saved unless the reader asks how many; a required question is required even when the price is open; any capture refusal fails unless the case expects it; known faults are pinned to their exact reasons.

Still open:

| Finding | Sev | Cases | What goes wrong |
| --- | --- | ---: | --- |
| SQK-07 | P0 | 3 | "Lay a new carpet for £300. I'm not going to fit a new front door for one hundred and fifty pounds." saves £300 + £150. "I'm not going to" is the one negation form left. |
| SQK-09 | P1 | 4 | A compound count with no "each", "Fit twenty one radiators at thirty five pounds", saves £35 as a priced line with no question, while "Fit 3 sockets at £85" is open and asks "for each or for all" (rt-fix-21 SQK-09). Same for "twenty five windows". |
| SQK-13 | P2 | 1 hostile | A distractor read as a correction swallows the jobs after it: "The skip is the customer's, so no £180 for that. In the hallway fit a new basin 975 pounds then loft fit a new basin two hundred and forty pounds then in the bedroom er board out the loft that's £15332" keeps two open rows; the £240 basin and the £15,332 loft have no rows, only one shared "is the work in or out?" question. |

Reader A (`readSpokenJob` rows, quantity x price by its price basis), same families, report only (Reader A rows are not saved):
- "Replace the skirting boards, with VAT it comes to £360." prices £360 (capture now leaves it open).
- "Paint the walls for £360. All prices include VAT." prices £360.
- "I'm not going to fit a new front door for £150." prices £150, alone or after another job.
- "N things at £X" with no "each" keeps £X as the line price, where capture now leaves it open and asks.

Fixed at f239448e: SQK-12 capture crash on unpunctuated room-led "each" lines (all 6 fuzz cases now ask).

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
- 30 Nov, f239448e: 7 of 1,553; plain fuzz 0 wrong, 0 crashes; hostile fuzz 0.
- 1 Dec, f239448e with the oracle tightened after the desktop review at c0f89a7b: 7 of 1,553 (same cases, pinned to their reasons); plain fuzz 0; hostile fuzz 1 (SQK-13). Expectations now follow RT-FIX-21: counts without "each", skirting at an area measure and "call it three hundred" must stay open.
