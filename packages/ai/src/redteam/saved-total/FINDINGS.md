# SQ-1000 findings (30 Nov 2026)

Head tested: `codex/sandbox/rt-fix-21` at d40a272c (#1156, RT-FIX-21 repair 2). Saved total = the capture parser's rows (what the review screen starts from), each row quantity x unit price; offered prices = the room and whole-job prices Reader A gives the review.

Corpus: 1,553 cases. Exact 746 (48.0%), asks instead of pricing 683 (44.0%), money wrong 124 (8.0%). Safe (exact or asks): 92.0%. Repair 2 made 22 earlier faults safe. Fuzz: 2,000 seeded quotes, 14 money wrong (all SQK-04).

| Finding | Sev | Cases | Status | What goes wrong |
| --- | --- | ---: | --- | --- |
| SQK-01 | P0 | 10 | new | A grouped amount before "all in" is cut to its first group: "£1,500 all in" saves £1.00, "£12,000 all in" saves £12.00. |
| SQK-02 | P0 | 17 | new | Money already paid or a deposit becomes a priced line and is added to the total ("They've already paid £100", "£250 paid up front", "£100 deposit to book the date", "She paid £250 last week", "£250 already received"). |
| SQK-03 | P0 | 5 | new | A said room or whole-job total becomes an extra priced line, so the total doubles ("That's £855 for the kitchen", "The whole job comes to £800", "The kitchen total is £600", "so that's £900 in total"). |
| SQK-04 | P0 | 3 | new | Run-on speech with a room heading and a joiner ("next", "And In the kitchen") drops the first job, and the total still shows as complete. The fuzz test finds 14 of these in 2,000 quotes. |
| SQK-05 | P0 | 26 | partly known (inc VAT is in RT-FIX-21); these spellings are new | VAT-included spellings beyond "inc VAT" are saved as the before-VAT price: "with VAT", "with the VAT", "including the VAT", "which includes the VAT", "including V.A.T." (also adds rows "A" and "T"), "including VAT that's £360", "with VAT it comes to £360", "All prices include VAT". |
| SQK-06 | P0 | 10 | new ("cancel the door at £100" forms are known) | "Ignore that" after a priced job, and "cancel the first one" in run-on speech, keep the cancelled price. |
| SQK-07 | P0 | 17 | known area (negated priced work, RT-FIX-21 repair 2 fixed "We won't" and "We will not"); these forms still fail | Negated work keeps its price when it follows another sentence or arrives in lower case: "We won't / We will not / We can't / Don't / We don't need to / They don't want us to … for £150", "The customer will … themselves for £150", "Never mind the patio at £2,000". |
| SQK-08 | P0 | 5 | known (RT-FIX-21) | Square metres at a per-metre rate still multiplies: "12 square metres at £40 a metre" saves £480 (m² at "per metre" is fixed in repair 2). |
| SQK-09 | P1 | 28 | new, policy | "Fit 3 sockets at £85" with no "each" saves £85 for the whole line (with a warning question). The builder almost always means each. Under the money rule this should stay open and ask. |
| SQK-10 | P0 | 3 | new | Mishearings: "three hundred n fifty pounds" saves £50; "…and a toilet for two hundred" (no "pounds") drops the toilet and the total shows complete. |

## Examples (saved line totals in pence vs expected)

### SQK-01
- `C-vat-gross-029`: "Plaster the ceiling for £1,500 all in including VAT." saved [100] expected [None]
- `C-vat-gross-047`: "Take out the old units for £1,500 inc VAT all in." saved [100] expected [None]
- `L-found-001`: "Paint the walls for £1,500 all in." saved [100] expected [150000]
- `L-found-002`: "Fit a new worktop for £1,500 all in, labour and materials." saved [100] expected [150000]
- `L-found-003`: "Paint the walls for £2,500 all in." saved [200] expected [250000]
- `L-found-004`: "Fit a new worktop for £2,500 all in, labour and materials." saved [200] expected [250000]

### SQK-02
- `H-deposit-007`: "Board out the loft for one thousand two hundred and fifty pounds. They've already paid two hundred and fifty pounds." saved [125000, 25000] expected [125000]
- `H-deposit-008`: "Fit a new front door for £600. They've already paid £100." saved [60000, 10000] expected [60000]
- `H-deposit-009`: "Fit a new worktop for three thousand five hundred pounds. They've already paid one thousand pounds." saved [350000, 100000] expected [350000]
- `H-deposit-010`: "Take out the old units for £1,250. £250 paid up front." saved [125000, 25000] expected [125000]
- `H-deposit-011`: "Tile the floor for six hundred pounds. One hundred pounds paid up front." saved [60000, 10000] expected [60000]
- `H-deposit-012`: "Fit a new basin for £3,500. £1,000 paid up front." saved [350000, 100000] expected [350000]

### SQK-03
- `I-rooms-015`: "Kitchen. Fit a new worktop for £600. Fit three sockets at £85 each. That's £855 for the kitchen." saved [60000, 25500, 85500] expected [60000, 25500]
- `I-rooms-017`: "Kitchen. Fit a new worktop for £600. Bathroom. Tile the floor for £200. The whole job comes to £800." saved [60000, 20000, 80000] expected [60000, 20000]
- `I-rooms-018`: "Kitchen. Fit a new worktop for £600. Bathroom. Tile the floor for £200. The whole job comes to £900." saved [60000, 20000, 90000] expected [60000, 20000]
- `L-found-014`: "Kitchen. Fit a new worktop for £600. The kitchen total is £600." saved [60000, 60000] expected [60000]
- `L-found-015`: "Kitchen. Fit a new worktop for £600. Fit a new sink for £200. So the total is £800." saved [60000, 20000, 80000] expected [60000, 20000]

### SQK-04
- `L-found-010`: "Bathroom fit a new worktop that's £230 And In the kitchen fit a new shower £150 cheers" saved [15000] expected [23000, 15000]
- `L-found-011`: "bathroom take out the old units £250 next in the landing lay a new carpet that's 20 pounds" saved [2000] expected [25000, 2000]
- `L-found-013`: "hallway plaster the ceiling £1550 next in the living room board out the loft that's three hundred and ninety pounds" saved [39000] expected [155000, 39000]

### SQK-05
- `C-vat-gross-019`: "Plumb in the washing machine for £360 with VAT." saved [36000] expected [None]
- `C-vat-gross-020`: "Board out the loft for one thousand five hundred pounds with VAT." saved [150000] expected [None]
- `C-vat-gross-021`: "Fit a new front door for £102 with VAT." saved [10200] expected [None]
- `C-vat-gross-025`: "Fit a new basin for £360 including the VAT." saved [36000] expected [None]
- `C-vat-gross-026`: "Paint the walls for one thousand five hundred pounds including the VAT." saved [150000] expected [None]
- `C-vat-gross-027`: "Replace the skirting boards for £102 including the VAT." saved [10200] expected [None]

### SQK-06
- `D-cancel-005`: "Fit a new worktop for three hundred pounds. Ignore that." saved [30000, None] expected []
- `D-cancel-013`: "Fit a new basin for £600. Ignore that." saved [60000, None] expected []
- `D-cancel-021`: "Lay a new carpet for one hundred and fifty pounds. Ignore that." saved [15000, None] expected []
- `D-cancel-029`: "Plumb in the washing machine for £1,200. Ignore that." saved [120000, None] expected []
- `D-cancel-037`: "Fit a new worktop for eighty five pounds. Ignore that." saved [8500, None] expected []
- `J-flat-110`: "fit a new worktop for three hundred pounds ignore that" saved [30000] expected []

### SQK-07
- `E-negation-020`: "Plumb in the washing machine for £300. We don't need to tile the floor for one hundred and fifty pounds." saved [30000, 15000] expected [30000]
- `E-negation-022`: "Board out the loft for £600. We don't need to fit a new basin for two hundred pounds." saved [60000, 20000] expected [60000]
- `E-negation-024`: "Fit a new front door for £1,250. We don't need to paint the walls for eighty five pounds." saved [125000, 8500] expected [125000]
- `E-negation-032`: "Fit a new basin for £300. They don't want us to lay a new patio for one hundred and fifty pounds." saved [30000, 15000] expected [30000]
- `E-negation-034`: "Paint the walls for £600. They don't want us to plumb in the washing machine for two hundred pounds." saved [60000, 20000] expected [60000]
- `E-negation-036`: "Replace the skirting boards for £1,250. They don't want us to board out the loft for eighty five pounds." saved [125000, 8500] expected [125000]

### SQK-08
- `B-mismatch-005`: "Fit skirting, five square metres at forty pounds a metre." saved [20000] expected [None]
- `B-mismatch-006`: "Fit skirting, 12 square metres at £40 a metre." saved [48000] expected [None]
- `B-mismatch-007`: "Fit skirting, twenty square metres at forty pounds a metre." saved [80000] expected [None]
- `B-mismatch-008`: "Fit skirting, 30 square metres at £40 a metre." saved [120000] expected [None]
- `K-demo-004`: "Tile the bathroom floor, twenty five square metres at sixty pounds a metre." saved [150000] expected [None]

### SQK-09
- `B-counts-127`: "Fit two sockets at £50." saved [5000] expected [10000]
- `B-counts-128`: "Hang 2 doors at eighty five pounds." saved [8500] expected [17000]
- `B-counts-129`: "Fit three radiators at one hundred and twenty pounds." saved [12000] expected [36000]
- `B-counts-130`: "Fit 3 downlights at £250." saved [25000] expected [75000]
- `B-counts-131`: "Replace four windows at thirty five pounds." saved [3500] expected [14000]
- `B-counts-132`: "Fit 4 spotlights at fifty pounds." saved [5000] expected [20000]

### SQK-10
- `J-heard-022`: "fit a new basin for a hundred and fifty pounds and a toilet for two hundred" saved [15000] expected [15000, 20000]
- `J-heard-026`: "paint the walls for three hundred n fifty pounds" saved [5000] expected [35000]
- `L-found-018`: "Paint the walls for three hundred n fifty pounds." saved [5000] expected [35000]

## What still asks instead of pricing (safe, but the builder has to type the price)

- Amounts with no currency word: "for 150", "for six hundred" (50 of 50 ask).
- Colloquial amounts: "two fifty", "twelve fifty quid" (32 of 32 ask).
- "two grand", "£2k", "1.5 grand" (12 of 12 ask).
- Day rates: "three days at £250 a day" (24 of 24 ask).
- Every spoken correction ("no, make that £350") asks, by design (45 of 45).
- Chatty speech with a filler opening ("So, um, …") mostly asks (71 of 76).
- Areas in m² said in words, and lengths, ask in about half the cases.

## Batch 2: fuzz families (d40a272c)

Plain fuzz (`fuzzCase`, 20,000 quotes at seed 777): 160 money wrong (0.8%), all one family.
Hostile fuzz (`hostileCase`: the plain quote plus one spoken distractor sentence, 2,000 quotes): 434 money wrong (21.7%), three distractors only.

| Family | Rate | Minimal transcript | Saved | Should be |
| --- | ---: | --- | --- | --- |
| FZ-1 (SQK-04) | 160 / 20,000 | "Loft plaster the ceiling that's twenty pounds in the living room tile the floor that's 1430 pounds" | £1,430 only, shown complete | £1,450, or ask |
| FZ-2 (new) | 119 / 132 | "Plaster the ceiling for £975. Leave the radiators, that would be £350." | £975 + £350 | £975 |
| FZ-3 (SQK-02) | 315 / 378 | "...They've already paid £100." / "She's paid a £250 deposit." / "I'll need £200 up front." in any position | adds £100 / £250 / £200 | no line |

FZ-1 needs all three: no punctuation, the quote opens with a bare room word ("Loft", "kitchen"), and a later "in the <room>" (with or without "and"). A full stop after the first job, or no opening room word, keeps the first job.

Safe in every position (0 faults): "Start at 8:30", "back on the 12th", "It'll take 2 days", "Done by 5pm", "The house is number 42", "It's a 3 metre run", "Two coats on everything", "All prices are plus VAT", "We won't do the ceiling for £90", "Not doing the shed, that was £400", "no £180 for that", "Ignore the bit about the garage".
