# Installed Web provenance must be bound to a known Core revision

Hypothesis: validating the installed Core revision before equality comparison prevents unbound Web package metadata from being displayed when both revision fields are absent. This is installed-package provenance, not proof of a running dashboard.

Base: b5c45258c1220dac38950ffe5db02cb57a52b400. No third-party source copied.

Before source edits, `node --import tsx --test test/component-provenance-binding.test.ts` passed 4/8. Both absent, both null, empty and malformed equal revisions incorrectly admitted Web metadata. Candidate passed 8/8. Exact valid binding retained; asymmetric absence and mismatch remained rejected. Candidate adds the existing SHA predicate before comparing the revisions, without changing plugin provenance behavior.

After `npm run build`, `node --import tsx --test test/component-provenance-binding.test.ts test/component-versions.test.ts test/source-version-build.test.ts test/source-version-buckets.test.ts` passed 15/15. `npm run typecheck`, `npm run build`, and `git diff --check` passed. Initial pre-build regression attempt failed because dist/source-version.js was absent; reran after the documented build prerequisite. Full suite not run. Independent evaluator returned unavailable outside configured session/window; this is local regression evidence, not independent approval. Live activation untested.

Artifacts: /home/hermes/experiments/2026-11-27/provenance-{plan.md,baseline.txt,candidate.txt,candidate-built.txt,typecheck.txt,build.txt}. Independent exact-head review is required before integration, release or activation.
