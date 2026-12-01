# SQ-1000 findings

Saved total = the rows `extractCaptureFixture` returns (capture parser behind the gateway's schema and citation checks), each row quantity x unit price; offered prices = the room and whole-job prices Reader A gives the review, checked by amount and scope.

## Now: `codex/sandbox/rt-fix-21` at f239448e (#1156, RT-FIX-21 repair 3 + SQK-12 fix, RT-FIX-24 merged)

| Run | Cases | Exact | Asks | Money wrong | Missing question only | Crash |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Corpus | 1,555 | 833 (53.6%) | 633 (40.7%) | 10 (0.6%) | 79 (5.1%) | 0 |
| Plain fuzz (seed 20261130, each job different work) | 2,000 | 894 | 1,106 | 0 | 0 | 0 |
| Hostile fuzz (distractor sentences) | 2,000 | 295 | 1,703 | 2 | 0 | 0 |

Oracle as of the desktop reviews at c0f89a7b, dba7ba8f and fc24fe87: a quote with no rows at all fails ("lost"); every said job needs its own saved row (a question never stands in for one), and an open row needs a question about it (naming or quoting it, or quoting what was said in its stretch of the transcript); a kept each-price must be the rate said for that row's work; a saved row matches a job only when its description names that job's work (`works`), and jobs said the same way must keep their said order; offers never stand in for a missing row, and a bad offer is always reported; each missing job needs its own open row or question, and a quote whose rows are all priced is short if any said job has no row; a price kept with no quantity counts as saved unless the reader asks how many, and then it must be a said each-rate (`rates`); a room total over unpriced items is the room's offer, never an item's price; required questions (VAT, "for each or for all", ambiguous shorthand) are required even when the price is open; any capture refusal fails unless the case expects it; known faults are pinned to their exact reasons.

Still open:

| Finding | Sev | Cases | What goes wrong |
| --- | --- | ---: | --- |
| SQK-07 | P0 | 3 | "Lay a new carpet for £300. I'm not going to fit a new front door for one hundred and fifty pounds." saves £300 + £150. "I'm not going to" is the one negation form left. |
| SQK-16 | P1 | 1 | Glued recogniser output "paint the walls for three hundred poundsfit a new basin for a hundred and fifty pounds" saves one £150 row for both jobs: the £300 walls are lost and the total shows complete. |
| SQK-09 | P1 | 4 | A compound count with no "each", "Fit twenty one radiators at thirty five pounds", saves £35 as a priced line with no question, while "Fit 3 sockets at £85" is open and asks "for each or for all" (rt-fix-21 SQK-09). Same for "twenty five windows". |
| SQK-17 | P2 | 1 | Same work in two rooms, run together: "upstairs bathroom fit a new basin for £150 downstairs toilet fit a new basin for £120" keeps one open basin row; the £120 basin is read as a correction and gets no row. |
| SQK-15 | P2 | 1 | "Bathroom. Tile the floor. Fit a new basin. Bathroom total two thousand pounds." saves "Bathroom total" as a £2,000 row beside the two open items, so pricing the items counts the money twice. (The kitchen twin, "The kitchen all in £855", correctly leaves both items open and asks.) |
| SQK-13 | P2 | 2 hostile | A distractor read as a correction swallows the job after it: "... The skip is the customer's, so no £180 for that. And Bathroom: rewire the garage, that's seven hundred and twenty five pounds, cheers." gives the £725 garage no row, only an "is the work in or out?" question. Same with "£5,047 rewire the garage". |
| SQK-14 | P2 | 79 | A price the reader cannot read is left open, which is safe, but with no question about it, so the builder gets no prompt: ambiguous shorthand ("two fifty", "for 5", "inc VAT three sixty"; RT-01-046..059 require a price question), garbled amounts ("six hundred bounds", "£ 300", "three hundred and fifty" with no currency), "call it three hundred", and the demo script B's last line "Hallway. Paint the walls." Not a money fault. |

Reader A (`readSpokenJob` rows, quantity x price by its price basis), same families, report only (Reader A rows are not saved):
- "Replace the skirting boards, with VAT it comes to £360." prices £360 (capture now leaves it open).
- "Paint the walls for £360. All prices include VAT." prices £360.
- "I'm not going to fit a new front door for £150." prices £150, alone or after another job.
- "N things at £X" with no "each" keeps £X as the line price, where capture now leaves it open and asks.

Fixed at f239448e: SQK-12 capture crash on unpunctuated room-led "each" lines (all 6 fuzz cases now ask).

Fixed by repair 3 (were open at d40a272c): SQK-01 grouped amount before "all in", SQK-02 paid and deposits as lines, SQK-03 said totals as lines, SQK-04/FZ-1 run-on room heading dropping the first job, SQK-05 VAT-included spellings, SQK-06 "Ignore that" and "cancel the first one", SQK-07 other negation forms, SQK-08, SQK-10, FZ-2 "Leave the X, that would be £350", FZ-3 payments in any position.

## What still asks instead of pricing (safe, but the builder types the price)

- Amounts with no currency word: "for 150", "for six hundred", and colloquial amounts "two fifty", "twelve fifty quid" (open, but see SQK-14: no question yet).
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
- 1 Dec, f239448e, oracle tightened after the desktop review at fc24fe87 (lost fails, no question-only coverage, per-work rates, open rows need a question; fuzz jobs are distinct work): 10 money wrong, 79 open without a question; hostile fuzz 2 (SQK-13).
- 1 Dec, f239448e, oracle tightened again after the desktop review at dba7ba8f (rates, room totals, said order, all-priced short totals, ambiguous shorthand and VAT questions): 9 money wrong of 1,555 plus 68 missing a required question; hostile fuzz 1.
- 1 Dec, f239448e with the oracle tightened after the desktop review at c0f89a7b: 7 of 1,553 (same cases, pinned to their reasons); plain fuzz 0; hostile fuzz 1 (SQK-13). Expectations now follow RT-FIX-21: counts without "each", skirting at an area measure and "call it three hundred" must stay open.
