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
| W1 | impl: peers + dev closure + E2E row + migrations | 1-5 | active |
| W2 | review: whole diff | 1-5 | todo |

## Decision log
- D1 (2026-12-17): Treat as compatibility upgrade like 05e752c (add peer versions + prove), not an `allow-version` user override. Rationale: AGENTS.md lessons (rc.5/rc.1 precedents).

## Findings / open questions
(none)

## Iteration log
- 2026-12-17 #1: ASSESS issue comment + registry (DSH latest 0.3.0-rc.3 requires cordis ~4.2.1, schemastery ~3.20.1, loader ~1.2.1, include ~1.2.1; service packages exist at 0.3.0-rc.3; `dsh-tool-executor-native` has no 0.3.0-rc.3). Move: dispatch W1. Rejected: separate research spike (implementer must discover API breaks by building anyway). Plan changes if 0.3 removes a service llmwiki depends on.
