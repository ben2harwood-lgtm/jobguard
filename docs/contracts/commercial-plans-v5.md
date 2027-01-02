# Commercial plans v5

Status: proposed. The founder chose the prices on 29 December 2026 (D09 v5). Nothing here charges, collects or publishes a price. D09, D05, D02 and G4-S still gate production.

This contract replaces `BUILD_PLAN.md` §§10.1.1 and 10.1.3 to 10.1.6, 10.1.8, 10.1.9 and 10.1.12, the "Quoting" and "Users" bullets of §10.1.2, and the parts of §§10.1.7 and 10.1.11 about counted jobs. Those sections now describe `subscription_pricing_policy_v4` synthetic history only. The two charges in §10.1.2 still never offset each other.

## Code

`packages/core/src/commercial-plans-v5.ts` holds the prices and rules. It has no database, provider, fee or finding import, and its inputs refuse unknown fields, so a job count cannot be passed in.

| Function | Answer |
|---|---|
| `commercialPlanCatalogueV5(band)` | The three plans at the opening or standard price, by month and by year |
| `commercialPlanForPeople(people)` | The smallest plan that fits, or none above 15 people |
| `commercialPriceBandOn(terms, date)` | Which price applies on a date |
| `computeCommercialPlanPeriod(input)` | One month's price, with a line for each plan and price used |
| `freeQuoteAllowance(input)` | Whether one more free quote can be sent |

## Rules

- **A month** runs from the billing day to the same day next month, in London calendar days (28 to 31 of them). Billing dates are counted from the day billing started. When a month is too short, its last day is used and the original day returns the next month: 31 January, 28 February, 31 March. A period that does not start and end on neighbouring billing dates is refused. Each day costs that day's plan price divided by the days in the month. The total is rounded once, half to even. Lines are split by largest remainder so they add up to the total.
- **Moving up** takes effect the same day, so the month is charged by the day. **Moving down** takes effect at the next billing day; a smaller plan part-way through a month is refused.
- **Opening price.** A company that first accepted before the standard price opened keeps the opening price for 12 months from that date. After 12 months it pays the standard price, but only if that price has opened.
- **Free days.** Days covered by the free first job or by a year already paid cost nothing.
- **Free quotes.** The first job is free from its first quote to its finish. A company without a paid plan can send 3 different quotes in each London calendar month, from the start and including the first job's quote, so an unfinished first job never means free quoting for good. A changed version of the same quote does not count again.

## Not built here

The saved plan agreement, the monthly statement, the plans page, yearly payment and the free-quote limit in the app are separate changes. The v4 tables, routines, screens and tests stay as they are until then, so saved v4 examples still open.
