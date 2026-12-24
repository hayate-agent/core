# Embedded Pi 1.10.0 – selective queue patch

Both tarballs are local install inputs, not republished upstream packages. The lockfile pins their integrity. They retain opaque queue handles so cancelling a single queued input does not drop another input with identical text. The 1.10 image normalization at delivery is preserved.

Rebuild in a temporary directory: `npm pack --ignore-scripts @earendil-works/pi-agent-core@1.10.0 @earendil-works/pi-coding-agent@1.10.0`. Extract each with `tar --strip-components=1` into `packages/agent` and `packages/coding-agent` respectively. For `agent` use `f=agent`, for `coding-agent` use `f=core/agent-session`. In each package restore `src/$f.ts` from `sourcesContent[0]` in `dist/$f.js.map` (create the directories). From the temporary root apply `patch -p1 < sdk-queue-source.patch`. In each package run TypeScript 7.0.2:

```
tsc --ignoreConfig --noCheck --target es2023 --module nodenext --declaration --sourceMap --inlineSources --declarationMap --rewriteRelativeImportExtensions --rootDir src --outDir dist src/$f.ts
npm pack --ignore-scripts
```

For the coding-agent also restore src/utils/{tools-manager,shell}.ts from their JS maps, apply native-search.patch with patch -p1 inside packages/coding-agent and include those two .ts inputs in the tsc invocation before packing. This changes Hayate's embedded SDK, not the standalone bundled Pi CLI. Search binaries are probed for host compatibility and version; new downloads use bin/<platform>-<arch> and isolated staging. Existing flat caches are left intact.

This transpiles only the patched modules; other files come from the published npm packages. Verify installation with `npm ci`, `npm run typecheck`, `npm test` and the vendored queue identity tests. Docker copies this directory before installing.

SHA-256:
- agent: `ff031505f40590b0170b2e93e543b1a6c1bd44e1211fdb8a50c384363b57c922`
- coding-agent: `6e2c8fffdc8d6ebd2d163f7becd2bf0392e64290a7e95477012f65afe5f32cd5`
- patch: `caf438e886f9d53de1712e6c9a32841ff028c0512df244306b58fa9e345c81ed`
