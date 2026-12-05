# Null working-memory recovery

Hypothesis: explicitly classifying null JSON roots and null handover entries as invalid records restores next-capture recovery rather than silently losing subsequent local handovers.

Base: 69fd88a2280c63a65c293cbbe848797029aa54fb, https://git.vanillacore.net/harness/core (configured source fork). Apache-2.0; original two-guard change and fixtures, no copied external code.

Baseline public WorkingMemory capture/recall fixtures: 2/4 passed; null root and null entry failed to retain the next capture. Wrong-shape and valid-record controls passed. Provider capture remained independent.

Candidate: guard falsy record and falsy entries before dereferencing properties, thereby using existing Invalid working memory recovery. No change to unsafe-file rejection, limits or provider policy.

Acceptance: 4/4 fixtures pass including restart readback; existing self-healing/symlink tests pass. Commands:
- node --import tsx --test test/working-memory-null-heal.test.ts (baseline 2/4)
- node --import tsx --test test/working-memory*.test.ts (candidate 14/14)
- node --import tsx --test test/memory*.test.ts test/working-memory*.test.ts (105/105)
- npm run -s typecheck (exit 0)
- git diff --check (exit 0)

Logs: /home/hermes/experiments/2026-12-01/{baseline,candidate,regressions,typecheck}.txt. Independent evaluator returned unavailable outside configured session/window. No independent approval, full-suite result, deployed activation or measured incident reduction claimed. Existing external exact-head review required before integration, release or activation.
