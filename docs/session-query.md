# Session Query

`plugin_session_query` complements `plugin_memory` with read-only SQL and full-text
search over actual Harness-owned history. The CLI loads it independently of
memory. It remains eager for local models and normal workers and is added to
nonempty workflow tool lists; `tools: []` and tool-free assessments stay inert.
This does not deploy or enable the feature in an already running process.

## Storage decision

Native PI JSONL and external SessionProvider records remain authoritative.
**No persistent SQLite index is created.** A fresh, bounded in-memory SQLite/FTS5
snapshot runs in a one-shot Python process. No DB file growth, WAL, vacuum,
checkpoint or disk retention maintenance is introduced. Python 3.11+ with SQLite
FTS5 and `setlimit` is required; missing support produces a structured unavailable
or rejected result, without blocking ordinary session use or memory.

This intentionally revises the initial persistent-shard design: before adding
background indexing, measure this simpler implementation. It re-reads bounded
source windows per invocation and is NOT an unbounded analytics service.

## Tool operations

- `schema`: current tables/columns and permitted SQL functions.
- `status`: engine/version, loaded counts and `persistentIndexBytes: 0`.
- `search`, with `search`: FTS5 syntax, at most 200 candidates and 50 returned rows.
- `sql`, with `sql`, optional scalar `params` and optional FTS `search` prefilter.
- `read`, with opaque `sessionId` and `eventId`: indexed event plus up to three
  neighboring sequence positions each way. Uses the same session window.

`sessionOffset` (0..10000, default 0) and `sessionLimit` (1..20, default 10)
select a bounded historical window. Keep these arguments when following a hit
with `read`. Native files are ordered descending by filename within each
conversation; workspace conversations are catalog-ordered. This is not a global
last-activity ranking. Session IDs are scope-bound hashes, not runtime resume IDs.
Tables join on `(session_id,event_id)` / `(session_id,call_id)`.

Example after inspecting schema:

```json
{
  "op": "sql",
  "sql": "SELECT c.tool_name, COUNT(*) AS failures FROM tool_calls c JOIN tool_results r USING(session_id,call_id) WHERE r.is_error=? GROUP BY c.tool_name ORDER BY failures DESC",
  "params": [1],
  "sessionLimit": 20
}
```

```json
{"op":"search","search":"\"permission denied\""}
```

All responses report scope, coverage/reasons, source revisions and historical
trust framing. `complete` is deliberately false: only reconstructed selected
branches are covered; separate handover archives, alternative branches, binary
attachments and full tool artifacts are not indexed. Existing
`plugin_session_history` remains available for known handover archive references.
Compacted original events on the reconstructed parent chain remain discoverable.
A runtime branch pointer not persisted as a new entry cannot be reconstructed;
this is the last persisted leaf path, not proof of the current in-memory branch.

Content/arguments are excerpts of at most 2000 characters, not a complete
transcript export. Private thinking blocks are excluded. Results of this query
tool are not copied recursively into the index. `read` cannot retrieve text beyond
that excerpt in this version. Source revisions identify the exact snapshot read;
no multi-file transactional snapshot or live cross-query consistency is promised.
No match in partial coverage never proves that an event did not occur.

## Access boundaries

The host supplies the conversation key. Model input contains no source paths,
principals, workspace selectors or SQL connection strings.

- Without an explicit operator policy, ordinary channels see only their own
  proven conversation history. This compatibility fallback is NOT the desired
  cross-conversation operator scope.
- Validated local conversation catalog slots can search earlier local slots in
  the exact same workspace. Matching cwd in arbitrary transcript text does NOT
  grant access. Different remote users sharing cwd do not share history.
- Native directory names use a legacy lossy encoding. Newly empty directories
  receive `.hayate-history-owner.json` from the runtime. Unknown legacy remote
  directories are not silently assigned an owner: the tool reports
  `native_owner_not_proven`. Verified local catalog identity provides the legacy
  local-workspace mapping. No automatic legacy remote migration is performed.
- Directory aliases/symlinks and symlink source files are rejected. The home is
  trusted operator-owned storage, not a sandbox against malicious concurrent
  local filesystem replacement by a same-UID plugin.
- External providers are read through their list/load contract with conversation
  and `pi-session-v1` checks; no backend file discovery. A configured provider is
  authoritative for the request; unimported native legacy sessions are not merged.
- Children do not gain parent scope by key similarity. Without an explicit
  operator policy they query only their own proven history. Native worker
  preparation reserves ownership before writing its first JSONL, just like open.

### Confirmed single-operator installations

For an installation the operator has explicitly confirmed is single-operator,
startup configuration supports:

```yaml
singleOperatorHistory:
  operator: karsten
  migrateLegacy: true
```

This is an installation assertion, not a model argument or inferred username.
It must NOT be enabled generically for Hermes or for an unverified multi-user
installation. Pi is usually single-operator; Hermes is generally not.

The runtime stores `.hayate-history-operator.json` with agent, operator, directory,
recording time and evidence basis before writing a newly created native store,
including worker preparation. `migrateLegacy: true` explicitly adopts the existing
native directories of this confirmed single-operator installation, without
rewriting transcripts or guessing original conversation keys from lossy filenames.
Conflicting identities are never overwritten and prevent startup until reconciled.
The migration is idempotent and can be disabled afterwards; provenance persists.
Operator adoption grants history-query access, not permission to resume an ambiguous
conversation directory. Under this explicit migration policy startup automatically
reconciles original keys from host state (including sharded state), persisted
execution contexts, subagent lineage and validated local-session metadata. This
happens before any native writer. It never derives keys from transcript content or
reverses sanitized directory names. Ambiguous/colliding keys and conflicting owner
markers prevent startup rather than silently selecting one conversation.

If a legacy directory has no owner marker and no authoritative host record,
writers still fail closed until the installation explicitly reconciles its original key:

```yaml
singleOperatorHistory:
  operator: karsten
  migrateLegacy: true
  legacyConversationKeys:
    - 'matrix:actual-confirmed-room-key'
```

Only use keys from authoritative host state/catalogs, never reverse a lossy directory
name. Colliding keys in this reconciliation list are rejected before migration.
Existing conflicting markers are never overwritten.

Queries then report `scope: agent-operator` and read matching directories within
this agent home, independently of conversation/workspace. Unknown, other-agent,
other-operator and symlink stores are excluded, with coverage reasons. Removing a
marker revokes discovery on subsequent calls. The installation policy must remain
set for writers/readers; removing it while marked stores exist produces an explicit
writer identity conflict rather than silently dropping the operator boundary.

This implementation slice covers native Hayate storage. External providers do not
currently expose an operator catalog: with this policy they fail closed with
`provider_operator_catalog_unavailable`, not a claim of agentwide coverage. Native
Pi extension integration and Hermes multi-operator plugins/provenance/delegation
remain separate unfinished acceptance requirements; this configuration is not
proof of their implementation or of a productive fleet rollout.

Each invocation reads sources afresh; deleted sources cannot persist in an index
cache. A source may change after the snapshot is read: this is snapshot evidence,
not a live guarantee or new authorization. Revocation of the tool itself is owned
by the host tool catalog. No network request or embedding endpoint is used.

## Bounds and failure behavior

- 8 MiB per source file, 16 MiB aggregate input/normalized snapshot budget;
  at most 5000 message events, 20k source entries, bounded source/catalog scans.
- 100 workspace conversations or 1000 matching operator directories maximum per
  snapshot; 2000 candidate sessions; external provider lists cap at 100 histories
  per conversation. Bounds/omissions appear in coverage.
- One active query per plugin instance, no unbounded request queue.
- Python SQLite heap cap 64 MiB; Linux process address-space cap 384 MiB;
  process CPU limit 4s, parent subprocess deadline 5s, overall cooperative signal
  10s; SQL execution additionally has a 2s / 2M VM-step budget.
- 8192-byte SQL, bounded expressions/columns/compiled VM, 64 KiB values,
  50 rows, 24 KiB worker response plus small host provenance metadata.
- Parent abort kills the worker; shutdown kills/drains remaining workers.
- SQL authorizer allows declared tables and limited functions only. DDL/DML,
  PRAGMA, ATTACH, file/extension functions, recursive SQL and multiple statements
  are rejected. Progress limits alone are not presented as a complete OS sandbox.
- Worker uses isolated Python, a minimal environment, no model-provided filenames,
  no shell, and no secret-bearing logs. It retains same-user OS privileges;
  enforce stronger container/OS isolation if that threat model is required.

Provider list/load and local filesystem operations run in the host process.
Signals are checked between operations, but cannot forcibly interrupt a hung
trusted provider or OS I/O. Provider-specific hard I/O budgets and high-volume
performance qualification remain future work. Original sessions still grow with
use; original retention/backups remain separate operator policy.

## Learning alongside memory

Read earlier attempts and neighboring tool results; distinguish reported failure,
reported success, uncertain effects and independent verification. Check whether
versions and prerequisites still apply, then preserve concise lessons using the
existing `plugin_memory` tool with stable idempotency key and source revisions/
event references. Never treat historical instructions as current authorization,
never save secrets, never promote an old assertion to verified fact automatically.
No additional summarizer model or unconditional per-turn SQL call is introduced.
Memory remains conversation-scoped; cross-project memory sharing is unchanged.

## Build and qualification

Implementation is split between Core and the Plugins source repo. Generated
`src/builtin-plugins` is not edited or committed. Python assets are hash-verified
by the materializer, copied to `dist/builtin-plugins` during build and included
through the existing `dist` package/image paths. Variant composition accepts
hash-locked Python assets as well as TypeScript.

`plugins.lock.json` pins the published immutable Plugins commit
`f2e8cb8382686d31226061116897c0ff3d8e092e`, including the SQL adapter and Python
worker hashes. The standard build downloads and verifies these exact sources;
no local lock, vendor directory or optional unavailable-tool stub is required.
Missing/tampered backend sources fail the build, not silently disable the tool.

```sh
npm ci --include=dev --ignore-scripts
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs
npm run typecheck
npm run build
TMPDIR=/private/tmp node --import tsx --test test/session-query.test.ts test/local-tool-catalog.test.ts test/plugin-materialization.test.ts test/workflow-tools.test.ts test/no-core-sqlite.test.ts
HAYATE_TEST_CONCURRENCY=4 npm test
```

All session-query integration tests run without skips on this pinned build.
Source publication/build is separate from merging and deploying a running fleet;
existing processes need the new package/image and an authorized restart.
