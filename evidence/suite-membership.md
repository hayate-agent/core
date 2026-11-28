# Fixture membership parser experiment

Hypothesis: reuse the already constructed fixture-path Set to reduce parseBenchmarkSuite CPU at least 10% on 3000 declared fixtures, deliverables and reference files, preserve output/errors and avoid >10% regression for one fixture.

Base: 42afc1ef145f41eeace9719fdc2d32923044f8d2, harness/core vc/main. Original implementation; no external source copied.

Public-parser probe (`node --import tsx probe.ts`, raw artifacts retained under /home/hermes/experiments/2026-11-28/suite-membership): seven batches, five calls per large batch, 1000 calls per small batch, ten warmup calls. Large median 68.853979ms -> 11.683545ms (83.03% lower); small median 4.623901ms -> 2.969118ms (35.79% lower). Parsed output and three validation error controls byte-identical as JSON. Sequential synthetic CPU measurements; warmup and JIT noise limit small-case precision. No live latency or model-token claim.

Candidate retains duplicate validation order and reuses that Set for deliverable/reference membership; input and order unchanged. New 3000-file regression asserts exact output ordering and duplicate/missing-path rejection. `node --import tsx --test test/benchmark*.test.ts`: 50/50. `npm run typecheck`: passed. Full suite and live runtime not tested. Independent evaluator reported unavailable outside configured improvement session/window; local data is not independent evaluation.

Independent external exact-head review required before integration, release or activation. This candidate branch is not activation. Existing reviewer route: kakashi-forgejo-writer. No merge performed.
