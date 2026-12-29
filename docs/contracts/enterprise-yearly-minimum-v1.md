# Enterprise yearly minimum v1

Pure rules for D16 `enterprise_site_capture_policy_v2` (proposed), in `packages/core/src/enterprise-yearly-minimum.ts`. They record nothing, post nothing and charge nobody: every result carries `chargeAuthorized: false`.

The contractor pays 10% of paid site-originated extras, or its agreed yearly minimum, whichever is bigger, never both. The 10% lines come from the existing fee statement (`enterprise-fee-statement-v1.md`) and do not change.

`computeEnterpriseMinimumYear` takes the agreed amount, the start month and the 10% fee total on each statement issued so far this year (1 to 12). For each statement:

1. Minimum so far = yearly minimum × statement number ÷ 12, rounded once, half to even.
2. Top-up so far = minimum so far less the fee so far, never below zero. For the top-up only, a fee total below zero counts as zero.
3. The statement bills that month's 10% lines plus the change in the top-up. A negative change credits back top-up billed earlier.

Total billed so far = fee so far + max(0, minimum so far − max(0, fee so far)). That is the bigger of the two whenever the fee so far is zero or more. Below zero, it is the minimum so far less the refund; fees later in the year use that refund up.

The top-up is its own line. It is never part of the fee base and never attached to an extra, job or client. Nothing carries into the next year. Ending early means fewer statements, and top-ups already billed stay billed. A new agreement version starts its own year. A free pilot is refused.

Not here: the setup fee, storing the agreed amounts and start month (ENT-TERMS, 0832), or posting the top-up line and its linked reversals (ENT-STATEMENT, 0833). Until then the stored agreement keeps `minimumCommitment` empty and the stored routines bill the 10% only, on practice data.
