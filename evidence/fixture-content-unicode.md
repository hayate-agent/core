# Benchmark fixture UTF-8 fidelity

Hypothesis: rejecting unpaired UTF-16 surrogate contents prevents accepting test data that the runner silently changes during UTF-8 materialisation. Applies to fixtures and reference solutions.

Baseline public parseBenchmarkSuite: 18/30 new cases passed; 12 malformed contents accepted. Temporary filesystem probe wrote U+D800 and read U+FFFD (55296 → 65533). Candidate validates shared contents conversion with a Unicode-mode surrogate-range regex; paired supplementary characters are not matched. Existing omitted/nonstring conversion remains unchanged and is outside this candidate.

Candidate: node --import tsx --test test/benchmark*.test.ts: 91/91 passed, zero skipped; new tests 30/30 including actual temporary-filesystem roundtrip for 18 valid inputs. npm run -s typecheck and git diff --check passed. Fixtures cover lone/reversed/repeated surrogates, valid supplementary pairs, BMP boundaries, replacement characters, combining marks, ASCII/newline and empty content.

Independent evaluator returned unavailable outside configured improvement session/window. Local evidence only; full suite, other OS and live activation untested. External independent exact-head review required before integration, release or activation. Original implementation under repository license, no copied third-party code.

Local artifacts: /home/hermes/experiments/2026-12-01/fixture-content-unicode/. Existing delivery reconciled first: 539 open PRs, no exact-head approvals, 499 REQUEST_REVIEW; blocked on external review. No existing candidate replayed, merged or activated.
