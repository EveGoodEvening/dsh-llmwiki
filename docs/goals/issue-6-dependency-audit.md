# Goal: fix issue #6 dependency-audit alert

Source: https://github.com/EveGoodEvening/dsh-llmwiki/issues/6#issuecomment-7330006755 — scheduled
`audit.yml` failure (`pnpm audit --audit-level=high` over root and the isolated agent-smoke runner).

## Control summary
- Proactive adaptive orchestrator: ASSESS → CHOOSE → EXECUTE (delegate) → EVALUATE → UPDATE; no fixed phases.
- Workers implement/review; orchestrator only inspects, edits this ledger, runs gates, commits.
- Implementer ≠ reviewer; never commit red; Conventional Commits; commit each green checkpoint; no push.
- Scope = AC below; leave scope only via Replan with decision-log entry.
- Single-slice goal (Proportionality): one implementer + independent REVIEW-LOOP on the diff.
- Final gate: every AC has verified evidence or valid blocker; no open decision/Fix/Replan finding;
  final review converged; rerun on the final tree: root and runner `pnpm audit --audit-level=high`,
  runner frozen ignored-scripts install + `dsh --version`, typecheck, lint, the read-only-policy E2E
  and agent-preflight tests touching `RUNNER_LOCK_SHA256`.

## Acceptance criteria
1. Root `pnpm audit --audit-level=high` exits 0 (already true on HEAD `65f6c5f`: 3 moderate only).
2. Runner `tests/fixtures/agent-smoke/runner` `pnpm audit --audit-level=high` exits 0.
3. Runner pins stay exact (Cordis `4.0.1`, Loader `1.0.2`, DSH `0.1.1-rc.2`); frozen ignored-scripts
   install and real `dsh --version` (`0.1.1-rc.2`) pass.
4. `RUNNER_LOCK_SHA256` in `scripts/agent-smoke.ts` and the read-only-policy E2E digest are updated
   together to the new lock hash; their tests pass.
5. AGENTS.md Lessons records the finding.

## Plan (single slice, Proportionality)
- firm: add runner overrides `cross-spawn: 7.1.2` and `ws: 8.23.2` (both ≥7 days old), regenerate
  the runner lock, sync digests, then independent review.

## Work items
| ID | Kind | AC | Status |
| --- | --- | --- | --- |
| W1 | impl: runner overrides + lock + digests + lesson | 2-5 | done |
| W2 | review of W1 diff | 1-5 | done (no findings; converged round 1) |

## Evidence (final tree)
- AC1: root `pnpm audit --audit-level=high` exit 0 (3 moderate).
- AC2: runner audit exit 0 (3 low, 10 moderate); lock has only `cross-spawn@7.1.2`, `ws@8.23.2`.
- AC3: worker frozen `--ignore-scripts` install in /var/tmp copy → `dsh --version` = `0.1.1-rc.2`;
  reviewer confirmed Cordis 4.0.1 / Loader 1.0.2 / DSH 0.1.1-rc.2 entries unchanged.
- AC4: both digests = `1d1c7f81c3b6147595908524061cac7bb704026f05cad2141d474dbb89cfa536`;
  47 agent-preflight tests and all 15 CI-flagged E2E cases (incl. read-only-policy) passed.
- AC5: AGENTS.md Lessons bullet added. Typecheck and lint green.

## Decision log
- D1 (2026-12-17) Which audit fails? Ran both locally on HEAD: root exit 0 (3 moderate); runner exit 1
  with critical/high `cross-spawn <7.1.1` (GHSA-w3gc-668g-rf8f, GHSA-m6qr-m48x-3xhh) via
  `@modelcontextprotocol/sdk`, and high `ws <8.23.0` (GHSA-37g9-w4hg-h9qr). Fix = runner overrides,
  following the 2026-10-31 precedent (zod/body-parser/qs). Versions: cross-spawn `7.1.2`
  (published 2026-11-29), ws `8.23.2` (2026-12-09); rejected ws `8.23.3` (published 2026-12-16,
  younger than seven days). Alternatives rejected: bumping runner DSH (would break the frozen
  legacy closure documented in Lessons).

## Findings
- F0: RunnerAuditReview reported no defects (digest, lock scope, ranges, publish ages, preflight checks).

## Iteration log
- I1: ASSESS ran both audits → identified runner-only failure; CHOOSE single IMPLEMENT-SLICE (W1).
  Rejected: root changes (root already clean). Would replan if overrides break the runner install or
  `dsh --version`.
- I2: W1 done by RunnerAuditFix; W2 independent review clean; gates rerun green → Final gate passed.
