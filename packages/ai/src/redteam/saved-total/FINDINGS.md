# SQ-1000 findings

Saved total = the rows `extractCaptureFixture` returns (capture parser behind the gateway's schema and citation checks), each row quantity x unit price; offered prices = the room and whole-job prices Reader A gives the review, checked by amount and scope.

## Now: `codex/sandbox/rt-fix-21` at 15fd46e9 (#1156, RT-FIX-21 repair 4)

| Run | Cases | Exact | Asks | Money wrong | Open with no question | Crash |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Corpus | 1,555 | 919 (59.1%) | 634 (40.8%) | 1 (0.06%) | 1 | 0 |
| Plain fuzz (seed 20261130, each job different work) | 2,000 | 894 | 1,106 | 0 | 0 | 0 |
| Hostile fuzz (distractor sentences) | 2,000 | 296 | 1,704 | 0 | 0 | 0 |

The oracle checks these rules (shaped by the desktop reviews at 33d37820, c0f89a7b, dba7ba8f and fc24fe87):
- A quote with no rows at all fails ("lost").
- Every said job needs its own saved row; a question never stands in for one.
- An open row needs a question about it: one that names or quotes the row, quotes what was said in its stretch of the transcript, or speaks to every row.
- A kept each-price must be the rate said for that row's work.
- A saved row matches a job only when its description names that job's work (`works`), and jobs said the same way must keep their said order.
- Offers never stand in for a missing row, and a bad offer is always reported.
- A room total over unpriced items is the room's offer, never an item's price.
- Required questions (VAT, "for each or for all", ambiguous shorthand) are required even when the price is open.
- Any capture refusal fails unless the case expects it.
- Known faults are pinned to their exact reasons.

Still open:

| Finding | Sev | Cases | What goes wrong |
| --- | --- | ---: | --- |
| SQK-17 | P2 | 1 | "upstairs bathroom fit a new basin for £150 downstairs toilet fit a new basin for £120" (no punctuation) keeps one open basin row. The £120 basin, in another room, is read as a correction: it gets a question but no row. The hardening thread keeps this as a correction by policy (both amounts asked). The punctuated version prices both. |
| SQK-14 | P2 | 1 | Demo script B's last line, "Hallway. Paint the walls.", is an open row with no question. Repair 4 narrowed the price question to rows that say a number or currency; the broad rule is pinned as `it.fails`, LATER. |

Fixed by repair 4 (15fd46e9): SQK-07 "I'm not going to", SQK-09 compound counts with no "each", SQK-13 the skip distractor swallowing the next job, SQK-15 "Bathroom total" saved as a row, SQK-16 glued "poundsfit", and SQK-14 shorthand and garbled amounts now asked (66 + 13 cases).

Reader A (`readSpokenJob` rows, quantity x price by its price basis), as checked at f239448e, report only (Reader A rows are not saved):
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
- 1 Dec, 15fd46e9 (repair 4): 1 money fault of 1,555 (SQK-17, policy) and 1 open row with no question (SQK-14 LATER); plain and hostile fuzz 0.
- 1 Dec, f239448e, oracle tightened after the desktop review at fc24fe87 (lost fails, no question-only coverage, per-work rates, open rows need a question; fuzz jobs are distinct work): 10 money wrong, 79 open without a question; hostile fuzz 2 (SQK-13).
- 1 Dec, f239448e, oracle tightened again after the desktop review at dba7ba8f (rates, room totals, said order, all-priced short totals, ambiguous shorthand and VAT questions): 9 money wrong of 1,555 plus 68 missing a required question; hostile fuzz 1.
- 1 Dec, f239448e with the oracle tightened after the desktop review at c0f89a7b: 7 of 1,553 (same cases, pinned to their reasons); plain fuzz 0; hostile fuzz 1 (SQK-13). Expectations now follow RT-FIX-21: counts without "each", skirting at an area measure and "call it three hundred" must stay open.
