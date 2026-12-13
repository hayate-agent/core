# Embedded Pi 1.10.0 – selective queue patch

Both tarballs are local install inputs, not republished upstream packages. The lockfile pins their integrity. They retain opaque queue handles so cancelling a single queued input does not drop another input with identical text. The 1.10 image normalization at delivery is preserved.

Rebuild in a temporary directory: `npm pack --ignore-scripts @earendil-works/pi-agent-core@1.10.0 @earendil-works/pi-coding-agent@1.10.0`. Extract each with `tar --strip-components=1` into `packages/agent` and `packages/coding-agent` respectively. For `agent` use `f=agent`, for `coding-agent` use `f=core/agent-session`. In each package restore `src/$f.ts` from `sourcesContent[0]` in `dist/$f.js.map` (create the directories). From the temporary root apply `patch -p1 < sdk-queue-source.patch`. In each package run TypeScript 7.0.2:

```
tsc --ignoreConfig --noCheck --target es2023 --module nodenext --declaration --sourceMap --inlineSources --declarationMap --rewriteRelativeImportExtensions --rootDir src --outDir dist src/$f.ts
npm pack --ignore-scripts
```

This transpiles only the two patched modules; other files come from the published npm packages. Verify installation with `npm ci`, `npm run typecheck`, `npm test` and the vendored queue identity tests. Docker copies this directory before installing.

SHA-256:
- agent: `ff031505f40590b0170b2e93e543b1a6c1bd44e1211fdb8a50c384363b57c922`
- coding-agent: `4a8219fd5623e1c2d323fe17b11a04c0c3cd33123faaedab8604d2c359607e6f`
- patch: `caf438e886f9d53de1712e6c9a32841ff028c0512df244306b58fa9e345c81ed`
