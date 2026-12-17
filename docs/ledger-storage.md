# Ledger storage engines

The execution ledger (`executions.json`, `review-executions.json`) uses an exchangeable
storage engine. Configure it in `hayate-agent.yaml`:

```yaml
storage:
  engine: plugins/ledger-sqlite/index.mjs   # default: partitioned-json
  activeLimitMiB: 8                         # default 8, 0 disables
```

## Active size

Every commit copies the active ledger, so its size bounds the cost per tool call. Two rules
keep it small:

- A settled turn keeps only unresolved tool calls (`pending`/`unknown`) with their input for
  reconciliation and audit. Calls with a durably recorded result keep their identity
  (`id`, `name`, `state`) only; input and result payloads are dropped at settlement and at
  startup reconciliation for older ledgers.
- Above `activeLimitMiB` (encoded size of the last commit) reconciled terminal executions
  (completed/cancelled, no unresolved intent, no token, result acknowledged, not protected by a
  pending host input, not reopenable as a contradictory completion) are archived to `executions.json.archive/` immediately instead of after
  `dispatcher.retentionDays`, and a log line reports it. Request-ID deduplication reads the
  archive, so archiving never permits a duplicate side effect. Unresolved records always stay
  active; if they alone exceed the limit, the log says so (at most hourly).

## Turn evidence writes

Turn admission, tool dispatch/result/event records and phase markers touch one turn row. They copy
only that row (the rest of the committed ledger is shared, never mutated in place) and
consecutive ones, typically from several sessions running tools at the same time, are committed
together in one storage write. A failing record rejects alone; any other ledger mutation closes
the batch, so the write order stays exact. A failed publication rejects the entire batch.

For a new plain chat without an assignment or worker claim, the started-inbox checkpoint and
pre-effect ledger admission can run concurrently. Neither alone authorizes execution. The host
joins both before allowing the effect transition; a failed pair retains the input. The first
Git snapshot can then overlap prompt preparation and, for runtimes with a mandatory pre-tool
barrier, inference. Routing that could dispatch work and the tools themselves wait for the
snapshot. Recovery, existing tasks and worker claims retain ordered admission.

Dependency shards and task-book pages stage independently. The built-in engine can also write
its temporary index while preparing rows. The index rename still waits for durable rows and
legacy backup. On failure the writer joins pending staging before starting the next transaction.

To measure locally, run `node --import tsx scripts/benchmark-dispatch-status.mjs <connector> --persist --chat --tree`.
Omit `--tree` to isolate storage. The offline SDK exercise reports time to the in-memory channel
(`delivery`) separately from full drain (`hayate`); it does not measure network, live inference,
production routing or independent assessment. Inclusive phase times overlap and must not be added.

| engine | per commit | notes |
|---|---|---|
| `partitioned-json` (default, built in) | one fsynced file per changed row + atomic index | content-addressed row files in `executions.json.parts/` |
| connector module | engine-defined | path relative to home or `file:` URL exporting `createLedgerBackend(file, arrays)` returning a `LedgerBackend` (`src/ledger-storage.ts`) |

Core contains no database. The SQLite connector lives in the Plugins repository
(`ledger-sqlite/`, `node:sqlite`, one WAL transaction writing only changed rows). Measured on
a copy of a live ledger (Raiden, 2026-12-11): partitioned-json 55 ms and 8 fsyncs per tool
call; SQLite connector ~24 ms and no per-file fsyncs.

Core owns the authority protocol for every connector and encodes rows itself (unchanged rows
reuse their cached bytes and SHA-256), so a connector only stores what it is given:

- `executions.json` is the partitioned index, or a pointer naming the connector that owns
  the ledger. A pointer is only published after the connector committed.
- A migration (or fresh ledger) first writes a durable intent naming the exact current file
  bytes and a per-migration nonce; the connector commit carries that marker. A crash between
  commit and pointer is completed at the next load exactly when the file is unchanged. Older
  connector data can never shadow a later file generation. After the connector commit the
  intent is marked `committed`; from then on missing connector data fails closed.
- Connector identity is the canonical module path or, if the backend reports one, its
  storage `location`: an alias or a copy of the module in a new software directory is the same
  ledger (pointer republished, never migrated or removed). Pointer and intent record the
  `location`, so the configured module serves the ledger even after the old module directory
  was removed. A connector's missing data (also `ENOENT`) is damage, never an empty ledger.
- A connector rejects with `rolledBack: true` only when its committed state is provably
  unchanged; any other failure fences the writer until restart.

Switching engines needs a restart; the first commit migrates (also back to partitioned-json)
and the superseded representation is reclaimed by the exclusive home owner. A pointer whose
connector holds no committed document refuses to load instead of starting from an empty ledger.
