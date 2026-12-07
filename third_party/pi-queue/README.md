# Local Pi queue packages

These two npm tarballs are fixed install inputs for the selective queue API. They
are not published packages. `package-lock.json` records their integrity; both
normal npm installs and Docker use these relative files and no loader.

Provenance: Pi SDK v1.4.0, commit `4a080252f06caf63a525d7873c5d94d3c23887e0`,
plus `sdk-queue-source.patch` (the two changed SDK production source files).
The patch is a snapshot, not an instruction to modify the SDK worktree. The
archives were packed with npm 11.19.0 after compiling the two package sources
with the SDK's installed TypeScript in an isolated copy of its `packages` tree.
The copied tree included its existing `dist` assets; this is not a demonstrated
clean-room rebuild from source. Source maps for the two changed files were
checked against the corresponding source. Repacking the same prepared tree
produced identical archives.

SHA-256:

- agent: `6d46e93f62829b1c72270063d504bb1b2593987e1697c71770131ec08bd9c269`
- coding-agent: `f77d95381aac21e8c87dd7dd7981280d16562b5b6f686afdfcdd17d013b321c1`
- source patch: `4294b3643e50648c707eb433e830796cefe6d309f30acae88f9749e52615e5f6`

To reproduce installation, retain these files with the repository and run
`npm ci`; Docker copies this directory before `npm ci --ignore-scripts`. For a
future SDK refresh rebuild and verify both packages together, replace both
archives, and regenerate and verify the corresponding lockfile integrity.
