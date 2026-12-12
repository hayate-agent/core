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
  SQLite.
- **Plugin** (`session-query-plugin.ts` + `session-query-worker.py`, hash-pinned in
  `plugins.lock.json`): maintains a persistent, incremental SQLite/FTS5 index at
  `<home>/session-index/index.sqlite` (WAL). Only appended bytes are re-read; large
  repeated texts are deduplicated. Queries run against temp views restricted to the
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
