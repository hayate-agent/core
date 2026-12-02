# Context maintenance

## Strategy ownership and startup selection

The bundled semantic boundary assessor and pure tool-result projection algorithm
are maintained in [hayate-agent/plugins](https://github.com/hayate-agent/plugins), pinned with immutable revision and hashes.
Core keeps the boundary state machine, persistence, usage observations, cooldowns,
authority checks, provider rotation and compatibility configuration validation.
No state/checkpoint format or default behavior changes in this extraction.

`contextStrategy: plugins/my-context.mjs` selects trusted local startup strategies.
The ESM default export is `{apiVersion:1, create({backend, model})}` and returns
`{assess, project}`. `assess(evidence)` is advisory and returns compact/handover/keep/
unknown; host boundaries still decide eligibility. `project(messages, policy)` is
a synchronous pure per-request projection, never a transcript rewrite. Preserve
call IDs, errors, nontext content and live result correlation. Return the original
array when unchanged. Class methods retain their receiver. Create only prepares;
strategies must not start receivers or unmanaged background resources.

Unknown/malformed modules fail startup, not silent fallback. This is trusted
in-process code, not a sandbox; custom projectors can inspect context and must
honor the runtime contract. The stock PI adapter no longer imports a concrete pruning
algorithm: the CLI supplies the selected projector. Other hosts embedding PiRuntime
must explicitly provide projectToolResults to enable projection. A missing projector
leaves request messages unchanged. Build/merge is not activation evidence.

### Local advisory/projection lifecycle

The administrative `/context-strategy` plugin supports `status`, `use <module>`,
`disable`, `baseline` and `reload`. Paths are trusted executable modules relative
to Harness home; command paths cannot contain whitespace. The async factory is
fully prepared and both receiver-bound methods validated before settings persist;
the pair becomes visible atomically only after successful save. Busy owners,
maintenance operations, invalid modules or save failures retain the current pair.
The plugin reserves Harness idle first, then the maintenance service. Direct
embedded maintenance operations also prevent a switch; during replacement new
maintenance/status operations reject with a retryable error rather than waiting.

`settings.local.yaml` stores `contextStrategy`: path replaces, null disables,
absence restores the captured installation baseline. Disable supplies unknown
advisory assessment and identity projection. It does not disable explicit manual
maintenance, host pressure policy, native overflow compaction or change provider,
compaction implementation, task grants or pending handover state. The runtime
callback reads the current pair at each request; an assessment captures its method
once and cannot be replaced while its maintenance operation is active.

Baseline restoration uses the prepared startup instance. Reload cache-busts the
selected entry module only; transitive imports retain Node ESM cache behavior,
and generations remain until process exit. Async create must only prepare pure
behavior; side effects of trusted imports/factories are not rolled back on failure.
This is not provider migration or a live replacement of compaction objects already
captured by existing runtime sessions. Existing startup default behavior is retained.

### Registered compaction wrapper selection

The administrative `/compaction-strategy` plugin supports `status`,
`use <registered-name>` and `baseline`. It selects only already registered trusted
wrappers, not module paths or downloadable code. The installation baseline is
`compaction.strategy` (default `native`); `settings.local.yaml` may persist a
`compactionStrategy` name. Removing the override restores the installation baseline
on restart. Missing names fail startup rather than silently selecting native.

A stable forwarding adapter lets already-open CLI-owned sessions use the selected
wrapper on their next explicit compaction. Each operation captures one strategy;
a running compact, working turn or maintenance operation blocks selection changes.
Validation and durable save precede publication. Unknown names, busy boundaries
or save failures retain the previous selection. Embedded sessions explicitly given
a fixed strategy retain that behavior; no provider replacement is performed.

`use native` removes an optional wrapper and performs real native compaction.
There is deliberately no no-op `disable` that could falsely acknowledge applied
maintenance. Automatic-maintenance policy is separate. Timeout, abort, checkpoint
after success and native overflow compaction are unchanged. CLI handover summaries
use an independent tool-free session, not this native compaction wrapper.
Plugin registration/removal and code reload are not supplied by this command.
Source merge/build does not activate a running installation.

The Harness checks context at serialized working-turn boundaries. PI native overflow
compaction remains a fallback. Maintenance does not call manual compaction while a
working tool is executing. Reviewer calls are not maintenance turns.

```yaml
contextMaintenance:
  enabled: true
  assessPercent: 60
  compactPercent: 75
  checkEveryTurns: 5
  cooldownTurns: 5
  autoHandover: true
  mainContextTokens: 131072
  workerContextTokens: 131072
  # Explicit inventory; location is not inferred from vendor/name/window size.
  localModels: [my-provider/my-local-model]
```

### Worker context within a single Harness turn

A dispatcher/subagent worker may make many assistant/tool exchanges before its
single Harness turn finishes. Harness before/after-turn maintenance cannot bound
that inner loop. The PI adapter therefore enables **native between-response
compaction at explicit role budgets**. Main, workers, dispatcher assessments and
validators default to 131,072 input-budget units. Models
explicitly listed in `localModels` default to earlier triggers of 16,384 for Main
and 8,192 for workers/assessments; those configured triggers are separate from
the absolute final PI-message admission cap below. Library callers without the composed policy retain legacy
Main ownership; the CLI supplies the complete policy. Values are safe integers
>=8,192 and cannot enlarge actual model capacity or remove native output headroom.
The reserve is calculated from the **actually selected model** after per-turn
routing and refreshed before the SDK's next-response check. The original stricter
operator/native baseline is retained, not the previous managed override, so an
approved budget increase does not stick at an older smaller threshold. Recent
retained context is at most one third of the remaining input threshold. Overrides
are in-memory and session-local. No model context window is forged.

This is a compaction trigger, not a hard billing/output quota: an indivisible
message or static system context can still exceed it, and compaction itself
consumes tokens. SDK compaction runs only at its safe boundary after settled tool
results, never by aborting an in-flight side effect or starting a replacement
worker. Failure retains the SDK's error/abort semantics, not a success receipt.
Worker instructions also require a bounded verified slice and an explicit
incomplete checkpoint for remaining work. Context-maintenance tool requests must
finish their working turn before the host performs handover; a long-running tool
cannot be handed over mid-effect. No new permission or replay right is granted.

The same partial object may be stored in `settings.local.yaml`. The core command
`/context-policy status|on|off|handover-on|handover-off` updates that overlay (admin
only). Threshold changes currently use the file and require restart. Unknown context
usage never becomes an invented percentage. It persists as `observation.usage=unknown`,
suspends automatic threshold actions and produces one durable informational notice
per runtime session (not a completion notice). Fresh known usage does not rearm that
notice; repeated compactions must not repeatedly notify chat. PI intentionally reports unknown immediately after compaction until a fresh
successful assistant response supplies usage. `beforeObservation` retains the latest
pre-turn decision independently of the post-turn observation. Failed-operation notices
include the sanitized stage and code already recorded in maintenance state, never
raw provider errors or checkpoint contents.

At assessment threshold the working agent gets a lightweight reminder on every
configured turn interval. Eligible automatic boundaries additionally use a bounded,
tool-free semantic assessment through the configured review model: recent branch
text is evidence, and incoming work is classified as checkpoint-resumable/new work
versus tightly coupled continuation, never as fresh authority. No incoming byte-to-token
percentage is fabricated. Malformed/unavailable assessments defer the operation.
Before a queued prompt, handover may run at `assessPercent` when the assessment
selects handover. After a useful work boundary, usage at `compactPercent` may select
compaction **even when autoHandover is enabled**. The original prompt remains in the
durable inbox and is passed unchanged to the seeded session, not executed by the
assessment or summary. A low-usage greeting without prior pressure causes no rotation.

Separate persisted compact/handover cooldowns survive restart and failed attempts.
A successful compaction retains `pressureSinceCompaction` until a safe pre-turn
handover or session replacement: relieving pressure must not erase eligibility for
a later semantically appropriate handover. Compaction therefore cannot continually
consume the handover cooldown or starve it by lowering usage. Unknown usage still
defers automatic action, including this remembered pressure. Explicit checkpoint
requests bypass cooldown and semantic assessment.

PI overflow compaction is independent and can bypass Harness completion notices.
A native JSONL `type=compaction` entry is evidence of a real compaction; absence of a
Harness notice does not prove no compaction occurred. This service does not yet
persist or announce every SDK-native compaction event.

### Final PI-input admission (separate from disk partitioning)

The PI adapter checks **every working and native summary stream**, after message
projection (including system context, recall, tool declarations and results).
UTF-8 JSON bytes plus framing are counted conservatively, with an absolute limit
of 131,072 units and output headroom within the declared physical model window.
This is a message-size admission guard, **not an exact provider tokenizer**:
provider templates, image-token expansion and later payload-hook rewrites are not
accounted exactly. Existing model metadata/windows are not enlarged or invented.

Byte-aware pressure at 75% of the role budget also triggers native compaction at
a settled tool boundary, even when a provider reports zero usage. Native summary
entries reduce the active projection; original transcript entries and call/result
pairs remain on disk and conversation identity is retained. No new concurrency
limit or history deletion is introduced.

If final admission fails, no working/summary provider stream is opened by that
call. The error explicitly retains history and requires maintenance; an oversized
recent tool result is never silently truncated or replayed. Request
`plugin_context_maintenance` with `compact` or `handover` and exact authority,
unfinished work and effect receipts. If the summary itself exceeds admission,
retrying it cannot help: use the existing verified archive-linked handover path
with a bounded preserve/resume checkpoint; reconcile unknown effects before
continuing. This guard does not claim to summarize an arbitrarily large pending
turn safely. Direct assessment HTTP paths outside PiRuntime are not covered.

Storage partitioning only reduces changed-payload durable writes. Global load,
snapshot/hash work and linear index publication remain; it is not evidence of
smaller model input, startup memory or CPU cost.

The bundled `plugin_context_maintenance` tool requests `compact` (after the current
turn) or `handover` (before the next queued turn) with
`preserve` and `resume` text. Requests are persisted and executed after review and the
working turn, not from inside the tool call. Finish the current turn at a coherent
checkpoint. Native summaries retain intent/corrections, decisions, verified results,
Git/PR/deployment state, open work and next steps. Never include secrets. Compaction
may lose details; persistent review state, inbox and authorization are not summaries.

## Durable recovery fence

Each maintenance operation has a durable ID, state and lifetime count of observed
failed attempts. Scheduler/guard checks are not attempts. Safe, idempotent seed
and archive-link recovery uses fixed absolute backoff (1 second exponential to
60 seconds) and stops after seven actual failures in an automatic recovery epoch,
including persistent identical errors. The lifetime count never resets on arrivals,
restart, a different error or explicit recovery. This does not lower task continuation
budgets. The previous capped `recoveryRetry` counter/deadline migrates without a
fresh budget; an exhausted old counter becomes blocked.

`recoveryStatus(key)` returns structured waiting/blocked information (operation ID,
failed count, reason, and deadline when waiting). Host pumps retain the inbox and
check this fence before claiming work. Task recovery/assessment also respects it.
No compact, summary or working prompt runs during backoff or a terminal hold;
no repeated failure is thrown/logged for these guard checks. A policy-disabled
mandatory preparation retains its intent as a policy blocker, not a false success.
Embedding hosts must honor this status after `prepareContinuation`, `beforeTurn`
and `guidance`; those methods no longer repeatedly throw a stored recovery error.

A rejected native compact/summary, uncertain rotation or interrupted persisted
in-flight reservation is **not proof of no effects**. It blocks automatic replay
immediately; safe idempotent recovery alone may retry. Summary uses native
compaction too. Unchanged prepared branches reuse the existing summary rather than
compacting again on a seed retry. Before effects, the host binds the queued
prerequisite to its operation ID durably; an applied receipt for that same operation
(including an explicitly reconciled handover) satisfies it without another compact.

Only the existing versioned, authorized host `admit` contract can reopen recovery.
Ordinary model requests, repeated arrivals, policy changes and a retry of an old
acceptance receipt cannot reset it. A compact with uncertain outcome requires an
explicit handover reconciliation, not another compact. Admission grants a new
bounded automatic epoch on the **same** operation ID and retains the lifetime count.
Unstarted intent can be cancelled; prepared/uncertain effects cannot be rolled back
by cancellation. Mandatory cancellation retains the fence and does not increment
failure counts. Optional foreground interruption retains its existing defer semantics.

Recovery emits one notice on entering waiting and one on entering blocked, with
stable delivery IDs. Delivery retries never redo maintenance. Diagnostics include
only allowlisted stage/code/error class/cause code and bounded SHA-256 correlation,
not raw exception messages, stacks, paths, prompts or credentials. Error fingerprints
and same-error counts distinguish actual failure sequences from scheduler pacing;
changing an error does not replenish the automatic epoch.

Durable outbox entries carry typed maintenance metadata. Internal dispatcher,
subagent and API result channels must not treat waiting/informational maintenance
as a completed working result. A terminal dispatcher hold records the closed
`maintenance-blocked` diagnostic and retains its recovery session, with no automatic
worker retry. Subagent/API terminal holds are failed results, never successes.
This prevents independent worker recovery from silently starting a fresh compaction
budget after the owner has reached needs-attention.

## Completion notices

After a successful maintenance boundary and saved state, Harness queues a short
separate completion notice to the originating reply destination: `♻️ Kontext kompaktiert.` or
`🔄 Neue Sitzung übernommen; Rückschau gespeichert, Verlauf archiviert.`. The handover notice
reflects the recorded `summaryStatus`: only when no retrospective was generated (timeout,
invalid, failed or unavailable summary) does it say that the new session continues from a
basic checkpoint and reads the archive as needed. Recovered older handovers without an
archive announce only the session switch. Notices use the conversation's language
(`language.conversations` / `language.default`, English if unset). A normally silent `NO_REPLY`
turn still delivers the notice through the normal reply destination/durable outbox.
No-op checks and cooldowns do not announce success. Failures report that maintenance
has not fully completed, without exposing model/runtime exception details or claiming
that the original session is necessarily still active. A pre-prompt recovery reports
its completion at the next boundary. The completion record and pending notice (stable
ID, conversation key, destination, text) are persisted together. Startup and periodic
ticks adopt pending notices into the durable outbox; acknowledgement happens only
after the outbox persistence barrier succeeds. A crash before acknowledgement retries
the same ID. Existing restored outbox entries are reused, not enqueued twice. Channels
without delivery-ID deduplication can still display duplicates after a send/crash;
this is at-least-once delivery, not a cross-system exactly-once transaction. A crash
after a runtime side effect but before its completion record is saved remains a
separate runtime-recovery limitation. Local-only turns without a destination retain
the inline notice behavior. Builds/merges do not activate this behavior in already
running instances.

## Handover archives and retrospective access

Each handover now captures the original active branch's text entries **before** native
compaction. It stores a backward-looking retrospective and a forward checkpoint in
`<home>/session-archives/<conversation-hash>/<archive-id>.json`. The archive records
source session ID, target ID after switching, entry IDs and timestamps for the archive.
The forward seed includes the current/next-steps section and the latest three operator
messages (bounded), plus the archive ID. Native compaction generates the retrospective
without a separate autonomous agent turn; model compliance with section instructions
is not guaranteed, so the checkpoint uses a bounded fallback when the label is absent.

`plugin_session_history` reads `section: summary` or paginates/searches original text
entries by archive ID, `query`, `offset`, `limit` and `charOffset`. Access is scoped to
the current Harness conversation key; archive IDs cannot address another conversation
or arbitrary files. Reads are bounded. The seed explicitly asks the new agent to read
the retrospective before continuing. This is model guidance, not a guaranteed read
acknowledgement; short forward state is already in the seed. Summary responses are
valid JSON with at most 1,500 characters per retrospective/forward field. Use
`charOffset` to page both fields; `retrospectiveTotalChars`, `forwardTotalChars` and
the corresponding `*Truncated` flags report remaining content. JSON escaping may
increase the serialized size; full text remains on disk. Images and non-text blocks
are not duplicated into the text archive; the native session remains the original.

Historical instructions are context, not new authorization. Archives may contain
sensitive task data just like session history; protect Harness home. No automatic
archive retention/deletion is implemented yet. A failed refreshed handover can leave
an unreferenced archive; it is retained rather than deleting possible recovery data.

## Maintenance cancellation and deadline

Native compaction has a five-minute host deadline. CLI handover summarization
uses an independent tool-free session with a 30-second deadline. A failed or stalled
summary falls back to an archive-backed checkpoint without claiming a generated
retrospective; the full source transcript is durably archived before rotation.
Compaction failure queues a handover when automatic maintenance and handover are
enabled, rather than permanently fencing the conversation or retrying compact. `/stop` also aborts pre-turn maintenance even when no
working prompt has started. This does not reset a review escalation or grant new
authorization. A backend ignoring cancellation may still finish its remote
request; cancellation is not a rollback of server-side computation.

## Manual handover command

`/handover [resume instructions]` immediately requests and performs a durable
fresh-session handover for the current idle conversation. It summarizes and
archives the old session, seeds the replacement and returns a completion/failure
notice; it does not start a working model turn or invent permission to continue.
The default resume instruction is to wait for the next operator request. Manual
requests work even when automatic context maintenance is disabled. Normal command
administrator authorization applies. Busy conversations, queued work and pending
outbox delivery are refused; finish or stop that work and retry. A runtime without
summary/seeding support reports failure rather than claiming a switch. Prepared
handover recovery uses the existing crash-safe transition. `/compact` remains
in-session compaction and is not a synonym for `/handover`.

## Handover

Explicit tool requests can hand over even when automatic handover is disabled.
Automatic handover is controlled by `autoHandover` (default true) and coexists
with post-turn compaction under the semantic boundary policy described above.
The CLI generates a retrospective in an independent, ephemeral, tool-free session
using the source session's selected model. It receives bounded historical samples
as evidence, not authority, and never calls the source session's native compact().
Unavailable summaries use an explicit archive-backed checkpoint instead. The full
source entries, including completed-effect evidence, remain in the archive. The checkpoint is
saved as a prepared transition before a fresh runtime session is opened. The new
session is seeded without executing tools. The next queued operator request reads
that seed as context and continues; no artificial autonomous continuation is enqueued
when there is no work. Channel, thread, queue, goals and review budgets remain owned
by the same Harness session key. Old native session history remains on disk.

Successful handover closes the old maintenance epoch: pending compaction,
continuation-preparation flags, failure diagnostics, retry deadlines, pressure debt,
usage observations and assessment counters are cleared. Turn/cooldown counters
start at zero for the fresh runtime session. The completed operation ID remains
as a receipt so a retained inbox prerequisite cannot compact the replacement again.
Later automatic maintenance depends only on the new session's actual usage. Legacy
completed handovers migrate once, rebasing any demonstrably newer turn counters.
Host task identity, authority, deadlines, pauses and completed/uncertain external
effects are unchanged; this is not a reset of business-task budgets.

A failed rotation retains the prepared summary and fences uncertain effects for
explicit reconciliation. When admitted recovery observes a changed old branch,
it refreshes the summary before rotation. Unchanged branches reuse the checkpoint.
An interrupted read-only summary is retryable, not an uncertain rotation.
If restart finds an interrupted rotation reservation, it blocks for reconciliation;
known settled seed/archive-link failures may retry the saved handover after backoff.
The PI adapter reuses an identical `harness-handover` message already on the active
branch and still retries its provider checkpoint. Checkpoint/archive-link failures
therefore do not append the same seed repeatedly, including after reopening the
session. Different handovers are not suppressed. This is recovery-oriented, not an
exactly-once model/side-effect guarantee.

Limitations: there is no automatic archival/pruning of native conversation history;
no automatic continuation without queued input; and no
UI notification for every maintenance operation yet. The service stores one small
state/checkpoint file per Harness session in `<home>/context-maintenance/`. Rotation
uses the existing session-provider binding contract; custom providers must honor it.
Failed native compaction and legacy native-summary failures are reconciled by
handover without replaying the failed compaction when policy permits. Genuine
policy, archive/persistence, seed and uncertain rotation holds retain intent and
the working-prompt fence. Embedded hosts without an independent summary callback
retain their runtime summary for normal handovers; failed-compaction recovery uses
an archive-backed checkpoint instead of that possibly broken native method.
