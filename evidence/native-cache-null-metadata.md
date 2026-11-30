# Optional native cache null metadata

Hypothesis (recorded before source edit): treating JSON null target package metadata as an incompatible optional cache target preserves fallback to normal downloading rather than throwing.

Base: 69fd88a2280c63a65c293cbbe848797029aa54fb, configured https://git.vanillacore.net/harness/core (origin https://github.com/hayate-agent/core.git). Original repository implementation; no third-party code copied. Existing Apache-2.0 license applies.

Public restoreVerifiedMatrixAddon test on five temporary target metadata fixtures (null, malformed JSON, array, empty object, wrong version): baseline 4/5 pass. Null throws TypeError before fallback. Candidate 5/5 pass, all targets unchanged. Candidate uses optional access and includes null in local type. No binary trust, version or checksum changes.

Command: node --import tsx --test test/native-addon-null-metadata.test.ts test/native-addon-cache.test.ts test/software-update-client.test.ts test/software-updates.test.ts
Result: 32/32 passed, no skips. Includes existing real exact-checksum binary restore, corrupt binary refusal and software-update regressions. npm run typecheck and git diff --check passed.

Artifacts: /home/hermes/experiments/2026-12-01/native-cache-metadata/{plan.md,baseline.txt,regressions.txt,typecheck.txt}. Infrastructure evaluator returned unavailable outside configured improvement session/window. Local fixtures are not independent review. Full suite, end-to-end live downloader fallback and activation untested.

Independent external exact-head review required before integration, release or activation. Candidate branch publication is not approval.
