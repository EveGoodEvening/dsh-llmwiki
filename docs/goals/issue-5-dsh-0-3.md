# Goal: fix issue #5 compatibility alert (DSH 0.3.0-rc.3 / Cordis 4.2.1)

Source: https://github.com/EveGoodEvening/dsh-llmwiki/issues/5#issuecomment-7772791535 — run
49810904821 on checkout `9e1ffef`: both probes (native, Cordis-latest override) fail at
`plugin-admission` against `@deepseek-ai/dsh@latest` `0.3.0-rc.3`, Cordis `4.2.1`.

## Control summary
- Proactive adaptive orchestrator: ASSESS → CHOOSE → EXECUTE (delegate) → EVALUATE → UPDATE; no fixed phases.
- Workers implement/review; orchestrator only inspects, edits this ledger, runs gates, commits.
- Implementer ≠ reviewer; never commit red; Conventional Commits; commit each green checkpoint; no push.
- Scope = AC below; leave scope only via Replan with decision-log entry.
- Single-slice goal (Proportionality): one implementer + independent REVIEW-LOOP on the diff.
- Final gate: every AC has verified evidence or valid blocker; no open decision/Fix/Replan finding;
  final whole-change REVIEW-LOOP converged; full gates (frozen install, peers check, build, typecheck,
  lint, smoke, unit tests, determinism, CI-flagged E2E, `check:compatibility`, root audit) rerun green
  on the final tree.

## Acceptance criteria
1. Packed plugin passes `dsh plugin add` admission on DSH `0.3.0-rc.3` (native deps) and with Cordis `latest` (4.2.1) override: `pnpm run check:compatibility` both lanes `complete`.
2. Strict standalone consumer (`skipLibCheck: false`, `pnpm peers check`) passes for DSH 0.3.0-rc.3 / Cordis 4.2.1.
3. Existing supported hosts remain admitted (peer entries not removed; existing E2E rows still pass); a native `0.3.0-rc.3` E2E profile-lifecycle row is added and passes under `CI=true GITHUB_ACTIONS=true`.
4. Root development closure moved to DSH 0.3.0-rc.3 / Cordis 4.2.x aligned family; any API migrations done in source/tests/smoke without weakening assertions; frozen install, build, typecheck, lint, smoke, units, determinism, root high audit green.
5. AGENTS.md Lessons updated with reusable findings (versions, API changes).

## Plan (reviewed: n/a, single slice)
- firm: one IMPLEMENT-SLICE following the 0.2.2-rc.1 precedent (commit 05e752c), then REVIEW-LOOP.

## Work items
| ID | Kind | AC | Status |
| --- | --- | --- | --- |
| W1 | impl: peers + dev closure + E2E row + migrations | 1-5 | done |
| W2 | review: whole diff | 1-5 | done (round 1: no findings, converged) |

## Decision log
- D1 (2026-12-17): Treat as compatibility upgrade like 05e752c (add peer versions + prove), not an `allow-version` user override. Rationale: AGENTS.md lessons (rc.5/rc.1 precedents).

- D2 (2026-12-17): DSH 0.3.0-rc.3 declares engines.node `^24.22.3 || >=26.13.1`; workflows pin 24.22.1. Options: leave (warning only, engine-strict off) vs bump CI pins. Choice: bump all workflow Node pins to 24.22.3, keep package.json engines unchanged. Rationale: upstream upgrade guide asks for it; hosted compatibility monitor must run the 0.3 host on a supported Node; plugin itself still supports older hosts.

- D3 (2026-12-17): DSH 0.3 range starts at `0.3.0-rc.3` (rc.1/rc.2 require Cordis `~4.2.0`, untested); Cordis adds `>=4.2.1 <4.3.0-0` (4.2.0 untested). Matches `>=0.2.1-rc.5` precedent; reviewer agreed.
- D4 (2026-12-17): root `zod` override removed — DSH 0.3 packages exact-pin `zod@4.6.6`; lock has a single zod 4.6.6; audit clean. Vite 8.4.2 / cross-spawn 7.1.2 re-resolved in range for new high advisories (policy-checked ages).

## Findings / open questions
- Reviewer ReviewDsh03 round 1: no findings in peers, migrations, zod override, Node pins, lockfile, runner lock.
- Residual (not blocking): hosted CI on Node 24.22.3 not yet run; issue #5 closes only after the next hosted monitor run.

## Evidence (orchestrator rerun on final tree, Node 24.22.3 / pnpm 11.7.0)
frozen install ok; `pnpm peers check` clean; build/typecheck/lint ok; smoke ok; units 317/317; agent preflight 47/47; determinism ok; `pnpm audit --audit-level=high` ok; CI-flagged E2E 15/15 (incl. 0.3.0-rc.3 row); `check:compatibility` exit 0, both lanes (host-selected and Cordis 4.2.1) passed.

## Iteration log
- 2026-12-17 #3: W2 independent review converged (no findings); orchestrator reran all gates green; Final gate passes.
- 2026-12-17 #2: W1 done (Node pin decision D2 via IRC). Move: independent review. Rejected: self-review.
- 2026-12-17 #1: ASSESS issue comment + registry (DSH latest 0.3.0-rc.3 requires cordis ~4.2.1, schemastery ~3.20.1, loader ~1.2.1, include ~1.2.1; service packages exist at 0.3.0-rc.3; `dsh-tool-executor-native` has no 0.3.0-rc.3). Move: dispatch W1. Rejected: separate research spike (implementer must discover API breaks by building anyway). Plan changes if 0.3 removes a service llmwiki depends on.
