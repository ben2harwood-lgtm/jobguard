# REVIEW.md — pre-review checklist for RED and hard PRs

**Status:** working rule (Ben, 30 Nov 2026: second-opinion Claude review before Codex). Codex stays the merge gate.

Claude's `/code-review` reads this file. Use it for the pre-review pass that runs **before** the desktop Codex review on every RED or hard PR, and on every repair round of one.

## The rule

1. **Who.** A separate Claude thread runs the pre-review. The builder never reviews its own work.
2. **When.** After the builder pushes and before the `desktop-review-please @ <sha>` request. Review the frozen head only.
3. **How.** Run `/code-review high` on the PR. Check every item in the list below that the diff touches, and report each as "checked, fine" or a finding with file and line.
4. **Fixes.** P0 and P1 findings go back to the build thread and are fixed before the Codex request. They are part of the same build or repair round, not an extra round. P2 and lower go in the PR body as "pre-review notes" for Codex to weigh.
5. **Out of scope.** A P1 outside the packet's own change is held and reported, not fixed in this PR.
6. **Record.** The PR body gets one line: `Pre-review: <thread>, head <sha>, <n> P1 fixed, <n> notes`.
7. **Codex still decides.** A clean pre-review never counts as Codex clean and never allows a merge.
8. **Keep the list current.** When Codex finds a P1 kind the pre-review missed, add one line for it below in the next rules PR.

## Recurring P1 kinds (from #1136, #1150, #1129 and #1149, Nov 2026)

### Identity and matching
- **Same key, two rows.** When two rows can share a code, invoice number or line id, the change must match on the exact identity (scope item id, fact id, reconciliation id, export line), never on a sum or a looser key. Test with two same-key rows. (#1136 same-code order lines; #1150 payment matched on observation id; second extra inheriting the first's paid balance.)
- **The thing claimed still exists.** A binding to a line, fact or observation must check that exact record is still there, not that an equal-looking one is. (#1136 claimed line replaced by an identical line.)
- **Held or competing records stay out.** Projections, history and work lists show only records the allocation or approval run accepted. Bind shown amounts to the record that produced them. (#1150 held payment shown as paid.)

### Money, quantity and units
- **Same total is not the same thing.** A change of unit, basis or rate item at an equal net total is a material change. Compare the stored unit and basis, not only the money. (#1136 each at £1 vs packs of ten at £10.)
- **Decimal quantities.** Use the v2 decimal quantity contract end to end (screen, route, SQL). No integer-only fields, no 1..1000 bounds. (#1136 10.5 m could not be corrected.)
- **Rounding.** Apply the exact pricing formula, range-check after rounding, and compare half-even limits by cross-multiplying, not by numeric division. (#1136 rounds 4, 5, 6.)

### Time and versions
- **Bound to what the user saw.** A form or command carries the revision and request ids captured when editing started, is checked under the order lock, and is refused as `STALE_REVISION` if they moved. Test a refresh and an import mid-form. (#1136 correction priced against a newer revision.)
- **One snapshot.** Facts compared across two reads come from one statement or one REPEATABLE READ transaction. Add an interleaved test. (#1150 duplicate groups vs facts.)
- **Old rows keep their old rule.** A new rule must not re-measure records made under the previous rule. Test with rows created before the migration. (#1136 pre-0787 prices.)
- **Superseding cleans up.** Replacing a pending request cancels its invitation and any queued send. (#1136.)

### Database routines and catalogue pins
- **Changing a routine's signature breaks pins.** Adding an argument to a SQL routine trips the LP-0 grant freeze, authority paths, money-trail security, deployment preflight catalogue and C21 pins, and breaks old app instances mid-rollout. Prefer keeping the existing signature (or a wrapper with it). If it must change, update every pin in the same PR and run all core-db shards. (#1136 16-arg `xa_price_v2`, all four core-db shards red.)

### Text matching (price book and quote understanding)
- **Allow-list, not keyword guards.** A line gets a book price only when it is a quantity plus supply or fit words around the item phrase. Anything else stays `needs_price`. Whole-line keyword checks over-match. (#1149 "Test and commission double sockets", "Strip out LED strip".)
- **Several items.** Joiners (and, plus, then, &, +, commas) that introduce a second item leave the line needing a price; work verbs joined to one item do not. (#1129 rounds 3 and 4.)
- **Non-fitting work.** Remove, strip-out, disconnect, dispose, move, repair and test lines never get a fitted rate unless the rate name carries that verb. (#1129 "Remove double sockets".)
- **Write the edge cases first.** For any matcher change, put the cases above in a table-driven test before changing the matcher.
