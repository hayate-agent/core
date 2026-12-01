# Benchmark model column experiment
Hypothesis: displaying the already grouped model identity in report rows distinguishes same-thinking runs from distinct models, without changing aggregation.
Base: 12210cab5afa9c7f51d7589932983fc8939ffaba (harness/core main).
Public renderBenchmarkReport tests: baseline 0/3 passed (model identities absent); candidate 3/3 passed. Fixtures include ordinary model pairs, pipe/backslash and HTML-sensitive names. Candidate escapes table delimiters and HTML-sensitive characters, preserving single-cell layout. summarizeRecord output unchanged by rendering.
Regression: node --import tsx --test test/benchmark*.test.ts — 64/64 passed, zero skipped. npm run -s typecheck and git diff --check passed.
Artifacts: /home/hermes/experiments/2026-12-01/benchmark-model-column/{plan.md,baseline.txt,regressions.txt,typecheck.txt}.
Independent evaluator returned: Nightly evaluator unavailable outside configured improvement session/window. This is local evidence, not independent review. Full suite, rendered-client visual verification and activation untested.
Original implementation under the repository Apache-2.0 license; no third-party code copied.
Delivery: candidate branch only. Independent external exact-head review required before integration, release or activation; reviewer to confirm display compatibility. No runtime files modified or live deployment attempted.
