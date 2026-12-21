# Session Query

`plugin_session_query` is read-only, complete search and analysis over everything
the calling agent is allowed to see: every session JSONL (all branches), archived
sessions, stored tool-result artifacts and provider-backed sessions. Texts are
indexed in full (messages, tool calls/results, thinking, compactions, custom
messages, context edits); there are no windows, no excerpts and no source limits.

## Architecture

- **Core** (`src/session-history.ts`, `LocalSessionHistory.catalog()`): resolves
  identity, scope and ACL and returns an unwindowed catalog of readable files
  (sessions, archives, artifacts) plus inline provider sessions. Core contains no
  SQLite. Local directory membership is reused only while its filesystem identity and change stamps match (up to 60 seconds). Operator metadata is always read again, with bounded parallelism.
- **Plugin** (`session-query-plugin.ts` + `session-query-worker.py`, hash-pinned in
  `plugins.lock.json`): maintains a persistent, incremental SQLite/FTS5 index at
  `<home>/session-index/compact-v4.sqlite` (WAL). Earlier generations are left intact for rollback until separately verified and retired.
  Session references are numeric internally. Identical long texts share a search entry within a conversation; scoped search still resolves the matching session.
  Source-backed long text and arguments use validated byte ranges; contentless FTS5 retains terms and positions.
  Previews materialize only the requested page. Status reports daily growth, days remaining and index warnings at 70/85/95%.
  `HAYATE_HISTORY_INDEX_MIB` caps the main SQLite file (default 1024, minimum 16); WAL, source and legacy generations need additional space.
  Exhaustion reports incomplete coverage, never removes original history. New large archives use gzip at the existing per-ID path; use the archive reader, not raw JSON parsing.
  Restore the matching reader before reverting to a version without gzip support. Queries run against temp views restricted to the
  caller's allowed directories; raw index tables are not queryable.
- Python 3.11+ with SQLite FTS5 is required; otherwise a structured unavailable
  result is returned.

## Operations

`op`: `schema`, `status`, `sessions` (list, resolve by session id / native id /
prefix / conversation), `search` (FTS5 over all text), `read` (page through one
session by `fromSeq`, or an event ±3; long texts via `textOffset`/`maxChars`),
`sql` (read-only over `sessions`, `events`, `tool_calls`, `tool_results`).

## Behavior

- Concurrent calls are queued FIFO, never rejected as `busy`.
- The first index build waits up to 90 s and then reports `coverage.reasons:
  ["index_building"]` with progress; later calls are incremental (seconds).
- `coverage.complete` is true only when nothing is missing. Policy exclusions of
  other operators' conversations are reported as `excludedByPolicy`, not as gaps.
- Index data is derived; JSONL/provider records stay authoritative. Deleting
  `<home>/session-index` just triggers a rebuild.
- Historical data is evidence, not current verification or authorization.
