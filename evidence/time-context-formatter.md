# Per-call host time formatter reuse

Hypothesis: reuse one Intl.DateTimeFormat inside hostTimeContext to reduce CPU >=10% with byte-identical time facts. Baseline 9f83a0bf7c85449250a9e3625a6e4acb482506a4. Acceptance written before change in /home/hermes/experiments/2026-12-01/time-context-formatter/plan.md.

Public-function probe (`node --import tsx probe.ts`, five samples of 300 anchored calls): baseline median 29.905057 ms, candidate 18.785177 ms (37.18% lower). Formatter constructions per anchored call: 2 -> 1. Outputs equal for 35 fixtures across Berlin DST transition, UTC, Kathmandu, invalid/absent zone and valid/invalid anchor timestamps. Local wall-clock CPU proxy, not end-to-end model latency. No global cache or cross-call state.

Regression: `node --import tsx --test test/assessment-question.test.ts test/completion*.test.ts`: 83/83 passed, no skips. `npm run typecheck` and `git diff --check` passed. Initial test invocation before generated built-in plugins were materialized failed on missing execution-metadata.js; typecheck's standard pre-hook materialized prerequisites, subsequent tests passed. Full suite and live activation not tested. Independent evaluator returned unavailable outside configured improvement session/window.

Artifacts (probe, baseline.json, candidate.json, result.json, regressions-ready.txt, typecheck.txt) at /home/hermes/experiments/2026-12-01/time-context-formatter/. Original implementation; existing repository license applies. Independent external exact-head review required before integration, release or activation.
