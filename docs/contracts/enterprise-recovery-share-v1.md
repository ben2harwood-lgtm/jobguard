# Enterprise licence and Recovery share v1

Pure rules for D16 `enterprise_recovery_share_policy_v2` (proposed), in `packages/core/src/enterprise-recovery-share.ts`. They record nothing, post nothing and charge nobody. Every result carries `chargeAuthorized: false`.

- `enterpriseYearOneCharges`: licence (opening or standard) or fixed price, setup, system links and the trial credit. A fixed price has no band and no share.
- `computeEnterpriseRecoveryShare`: cumulative for one contract year.
  1. Starting level = net extras value per job from the ENT-9A baseline over exactly 12 months, unrounded, times the jobs counted this year.
  2. Shareable = paid extras that came through the app, minus the starting level, never below zero. Extras the office logged itself this year are not an input.
  3. Share = 20% of that through `calculateCumulativeFee`, rounded once half to even, then capped at twice the licence.
  4. Posting = share minus what is already posted this year. A negative posting needs the derivation it compensates and returns it. The statement must check that derivation belongs to the same firm and contract year.

The caller must supply `paidRecoveredNet` and `jobs` for exactly the same jobs; paid extras with no jobs are refused. A fixed price or a trial is refused. An incomplete or uncomputable starting level refuses with `STARTING_LEVEL_REQUIRED`; it is never read as zero.

Not here: storing the agreed terms (ENT-TERMS, 0832), or running the monthly statement on them (ENT-STATEMENT, 0833). Until then the stored fee routines (0276, 0290, 0298) keep the v1 reference terms.
