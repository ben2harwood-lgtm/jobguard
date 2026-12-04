# CLAUDE.md — JobGuard

This repository is **JobGuard**: a UK "profit watchdog for builders" SaaS (jobs, quotes, money, recovery). It is multi-tenant and handles money, so correctness and isolation matter more than speed.

Two founders work on it, **Ben** (build and product) and **Tommy** (sales). Either of you may be the person talking to Claude.

## Read before doing anything

1. `READ_FIRST.md` — the reading order for the build.
2. `AGENTS.md` (rev 3.0) — engineering rules and the §5 non-negotiables. Follow them for every code change.
3. `BUILD_PLAN.md` (rev 3.0) — milestones, gates (G0–G5), contracts and task cards.
4. `docs/decisions/d01`–`d16` — founder decisions. All are still **proposed** until Ben approves them. Never treat one as approved, and never change one yourself.

## Ground rules

- **Never make up a fact about JobGuard.** If it isn't in this repository, say so.
- **Prices:** the current plan is D09 v4 (Solo £29 with 4 jobs, Builder £69 with 7 jobs, £20 per extra job, a 10% success fee on extra money found or recovered, and the contractor deal at 10% of site-logged extras). The source of truth is `docs/decisions/d09-plan-tiers-metering.md` and `sales/JobGuard Sales Bible/04 Pricing and plans.md`. Ben confirms the price list.
- **Sales claims** must match `sales/` and must not promise accuracy figures the gates haven't measured (see the G2 gate).
- **Work through branches and pull requests.** Don't push to `main`. One task is one branch and one pull request, with tests run.
- **No secrets in the repository.** Keys live in the hosting provider's settings; `.env.example` shows names only.
- `jobguard-app.html` and `jobguard-gen2-build-plan.html` are design references, not code and not rules.

## Where things are

- Sales material: `sales/JobGuard Sales Bible/` (8 parts) and `sales/JobGuard Contractor Sales Bible.md`
- Pricing and income research: `reports/`
- Suppliers and data routes: `docs/operations/provider-register.md`
- Deploying: `DEPLOY.md`
- New to the project? Start with `TOMMY_START_HERE.md`.
