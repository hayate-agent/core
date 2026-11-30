# Overflow-safe benchmark median

Hypothesis: finite midpoint overflow handling in public summarizeMetrics prevents finite duration/output-token medians becoming Infinity while preserving normal, subnormal and nonfinite semantics.

Baseline: remote main 9f83a0b (full base recorded by git parent); new public API fixtures passed 6/10, four finite extreme cases returned Infinity or -Infinity.
Candidate: preserve sum/2 unless both midpoint operands are finite and their sum is nonfinite, in which case halve operands first.

Acceptance and results: node --import tsx --test test/benchmark*.test.ts passed 61/61, zero skips, including all 10 new fixtures. npm run -s typecheck and git diff --check passed. Fixtures exercise equal and unequal positive/negative extremes, opposite signs, ordinary values, odd length, subnormals and nonfinite inputs; caller input remains unchanged.

Artifacts: /home/hermes/experiments/2026-12-01/metrics-median-overflow/{baseline.txt,regressions.txt,typecheck.txt,plan.md}.
Independent evaluator returned unavailable outside configured session/window. Full suite and live activation untested. Original code under repository Apache-2.0; no externally sourced implementation.

Delivery: independent external exact-head review required before integration, shared release or activation. Source branch alone is not activation.
