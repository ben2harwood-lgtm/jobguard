# Merge trains for v2/main (merge-speed fix 3, Ben 13 Dec 2026)

A train lands 5 to 8 checked PRs together after **one** full CI run, instead of one 30-minute-to-3-hour run per PR.
The merge thread runs it. Nothing about who may approve a merge changes.

## Who may ride

A PR rides only if, at its **current head**:

1. it is open, ready (not draft) and targets `v2/main` from this repository;
2. **RED**: its own `checks` is green (a RED pull request always runs everything). **Routine**: `checks` or the named
   `quick` check is green. A ready routine pull request runs only the quick checks (core checks, lane lint, the DB
   shards, secrets, dependency scan, builder lines); its `checks` fails on purpose with "it lands in a batch". The train
   runs the browser and seed suites once for every rider. A bare red `checks` without a green `quick` never rides;
3. an independent review is CLEAN: a different model from the builder's (for Claude-built pieces, a desktop
   Codex review session), recorded with a `Reviewer model:` line;
4. if it is RED (money, firm isolation, migration or anything Ben marked RED): **Ben's own merge words name it**. A
   relayed message, a card tapped by an agent, or "merge all" said before the PR existed is not enough.
   T2 pieces need no words (Ben, 25 Nov: "merge T2 when clean").

Since the faster build plan (Ben, 21 Dec 2026 20:55 UTC) the tool also reads each PR's body and changed files:

5. RED is worked out from the approvals file, the PR body's `Tier:` line, a `[RED]` title **and the changed files**
   (migrations, sign-in and identity, money, firm separation: `tools/pr-meta.mjs`). A piece that is RED by its files
   but not marked red is refused until it is, with Ben's words.
6. The PR body names its `Builder model:`. Sonnet never builds RED. The approvals file's `reviewer` must be a different
   model from the builder. A missing line is a warning until 4 Jan 2027, then a refusal.
7. Test-setup changes (`.github/**`, `tools/ci-plan.mjs`, `tools/merge-train.mjs`, `tools/pr-meta.mjs`) ride only with
   Ben's own words, like RED.

After a train lands, the push run on v2/main finds the train's `full-proof` check on the exact same commit and repeats
nothing heavy (plan mode `proven`). If that can't be proved, the push runs everything.

The merge thread writes these facts into an approvals file (format in `tools/merge-train.mjs`). The tool refuses any
entry that doesn't claim them, then checks 1, 2 and the head live on GitHub.

## Steps

1. **Pick** 5 to 8 riders. Prefer pieces that touch different files. Two pieces that touch the same files or
   redefine the same database routine go on different trains.
2. **Check**: `node tools/merge-train.mjs check --approvals=train.json`.
3. **Build**: `node tools/merge-train.mjs build --approvals=train.json --name=20261213-a`. This merges each
   rider into `train/20261213-a` from v2/main's tip with plain `git merge --no-ff`, in PR order. A rider that
   conflicts is dropped and reported; it lands alone or on the next train. Nobody hand-edits a train. Then it runs
   the V2 migration order check on the combined tree. Until #1431 is on v2/main that check isn't there, so a
   train that adds a V2 migration is refused: land those pieces on their own.
4. **Push and open** `train/<name>` as a **draft** PR into v2/main titled `Train <name>: #a #b #c ...`, with the
   `full-ci` label. The lane lint's train rule checks every commit is a clean merge of a registered piece's exact tip.
5. **Wait for one green `checks`** on the train head. If it fails, find the piece that broke it from the failing
   test, drop that piece, and build `train/<name>-b`. Never push a fix onto a train. Train branches can't be
   force-pushed or deleted.
6. **Land**: `node tools/merge-train.mjs land --approvals=train.json --name=<name> --pr=<train PR> --confirm`.
   It refuses if v2/main moved since the build (rebuild as `-b`), if any rider was closed, merged, made draft,
   retargeted or moved, or its own `checks` isn't green, or if the train's `checks` isn't green. It then fast-forwards v2/main to the train head. GitHub marks every rider and the train PR as merged.
   The require-checks ruleset still guards the move.
7. **Record**: one comment on each rider (`Landed in train <name> at <sha>`), and update the migration register
   for any V2 migration that landed.

## While a train is in CI

Don't merge anything else into v2/main. Landing needs a fast-forward. An urgent single merge means rebuilding the
train afterwards (one more CI run).

## Why this is safe

The train head is exactly the commit that passed CI. Landing moves v2/main to it with no new merge. Each rider is
byte-for-byte the head that was reviewed. The tool refuses moved heads, and the lane lint refuses hand-edited merges.
