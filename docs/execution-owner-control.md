# Native execution-owner reconciliation

A configured Dispatcher exposes a **local process-owner-only** Unix socket at
the socket named by `<agent-home>/operator-control/owner.json`. The private
atomic pointer names a unique socket for the current process. Its directory is
mode 0700 and its
socket mode 0600, owned by the native runtime UID. This is deliberately the same
local filesystem trust boundary as native lifecycle maintenance, **not** an
inference API, dashboard route, model tool or permission granted by an API key.
It does not provide isolation from arbitrary programs already running as that
UID. Do not expose/forward the socket or grant its directory to untrusted users.
No channel, network credential, integration or admin setting is enabled by it.

Use it when an operator must reconcile new verified facts or clarify a temporary
phase restriction in an **existing** execution without hand-editing live state,
creating another business writer or impersonating a parent conversation through
an inference session. It calls the ordinary Dispatcher decision path: original
scope, decision limits, claim fencing and independent admission remain binding.
It cannot submit/replace an execution, lift a manual pause,
answer a question, cancel, extend expiry or reactivate held legacy work.

For a blocked sequential `assessment-blocked` intent with explicitly retained worker pins, use `op: "inspect-rebind"` with the exact id and parent. Check the returned old and live worker and reconcile real effects. Send `op: "rebind-worker"` with id, parent, fingerprint, stable requestId and bounded evidence. Only a complete paired transcript and a fresh planner reassessment permit changing to the live same-role worker. The original intent key, checkpoint, counters and transcript remain; the previous route is archived. This is not a replay grant or a way to unpause a duplicate. Inspect status and worker results after recording; reuse the request identity after a lost reply.

If the live worker changes again, an original (pre-migration) pin does not
authorize the new worker. To keep the already migrated worker for that execution,
explicitly pin its **destination** model and thinking level in that execution's
`retainedWorkerRoles` before the rollout. This neither migrates the intent again
nor changes the saved plan. Classifier, planner and validation checks still apply.

For a paused sequential assessment with a settled report, use `op: "inspect-review-route"` with id and parent. Compare the entire previous and proposed profiles (including all future roles). Only the live profile can be selected. Approve with `op: "migrate-review-route"`, id, parent, fingerprint and stable requestId. The original report, checkpoint, planner provenance, accepted outcomes and counters remain unchanged. The owner operation records the prior profile. A previously pending decision can now wake the settled assessment via normal admission; without pending input it remains held. No effect replay or completion waiver is granted.

One UTF-8 JSON frame terminated by newline is accepted per connection (maximum
8000 wire bytes). A status request names both exact scope components:

```json
{"op":"status","id":"<execution UUID>","parent":"<exact parent key>"}
```

After reconciling the current revision, an operator decision is:

```json
{"op":"decide","id":"<execution UUID>","parent":"<exact parent key>","expectedRevision":20,"requestId":"operator-reconciliation-v1","text":"Verified fresh facts and an explicitly scoped continuation within the original mandate; preserve original permissions and unknown effects."}
```

An explicit `op: "consolidate"` frame additionally names `replaces` (exact applied
active request IDs) and may carry the existing typed `followUp` object
`{task,role,reason,evidence}`. This calls ordinary
`Dispatcher.consolidateDecisions`: archive exact originals first, preserve the
monotonic decision revision and original mandate, attach only once at a settled
boundary, and require independent readiness before working effects. It never
creates another execution or competing writer. Pending directives cannot be
retired. This lets a real operator represent remaining authorized publication or
repair absent from a saved plan instead of repeatedly steering an unschedulable
verification slot. It is explicit owner steering, not automatic permission lifting.

The text limit is 4000 UTF-8 bytes. `expectedRevision` is checked atomically inside
the serialized store commit; concurrent steering requires reinspection. Exact
request-ID/text retries return the existing receipt without duplicating it or
waking work again. A lost connection is NOT evidence of failure: reconcile using
the same identity, never invent another request to repeat an uncertain effect.
A receipt explicitly says `executionStarted: false`: recorded steering is not
proof of independent admission, working execution or completed effects. Verify
actual original task/step identity, tool observations and outcome separately.

The host drains accepted requests and removes only its own socket inode during
graceful shutdown. Unsafe directory ownership/permissions fail closed. Unique endpoints permit restart after a process crash without unlinking an
unknown socket; the private pointer is atomically replaced. Native lifecycle
single-owner locking remains responsible for preventing two agent processes.

## Freeze a loop for scheduler handoff

The same private owner socket accepts `{ "op": "freeze-loop", "parent": "<exact conversation key>", "digest": "<sha256>" }`. The digest is SHA-256 of UTF-8 `JSON.stringify({prompt: loop.prompt, everyMs: loop.everyMs, sourceId: loop.sourceId})`, using the exact inspected prompt, interval and source identity. Legacy loops without a source ID retain the older digest shape; a newly created replacement always has a new source ID. The host checks this fingerprint before setting the existing loop paused and durably saving it. It does not change the schedule, remaining count, tasks, HOLDs, or any already queued turn; unlike `/loop pause`, it does not filter the queue. A retry of the same operation is safe. The inverse `{ "op": "resume-loop", "parent": "<exact conversation key>", "digest": "<same scope sha256>" }` uses the same checks and resumes only that unchanged loop. It preserves the original next-at time, remaining count, queued work and task authority; it does not request an extra immediate run. Both operations acknowledge only after persistence. A lost response requires reinspection, not assumptions. Existing timer turns retain their existing crash-durability semantics; this operation does not make them newly durable.

This is only a handoff primitive, **not** a migration transaction: provision and validate the intended cron job separately, freeze the verified source before enabling it, and reconcile an interruption at each boundary. Never enable both schedules at once. Check the new destination, timezone, original prompt and cadence. The host owner must explicitly authorize every handoff; this endpoint is not exposed to model tools or network clients.

## Retire a superseded Loop assessment

A completed Loop occurrence can still own the next timer slot through an old
sequential assessment. Never infer that its effects are safe from the timer,
a report, or a completed Main state alone. First verify the external receipts,
including pending decisions, and exclude any unaccounted effects. Then the
same-UID owner can explicitly retire **one** obsolete assessment:

```json
{"op":"retire-scheduled-assessment","id":"<execution UUID>","parent":"<exact key>","occurrence":"<session task id>","source":"loop:<sourceId>","orderRevision":28,"expectedRevision":1,"checkpointHash":"<status hash>","requestId":"<stable id>","text":"<reviewed receipts and disposition>"}
```

This requires the matching idle live Loop, completed supervisor and scheduled
order, exact binding, revision and checkpoint, settled worker report, contract
and assessment receipt. A bare intent, unknown effects, active claims, manual
pause, stale generation and pending deliveries fail closed. Success cancels
only this obsolete child, retaining its checkpoint, decisions and original
intent with the owner receipt. It neither certifies business completion nor
starts work. Other holds still apply. After lost acknowledgement inspect the
ledger and reuse only the exact frame. Check the next normal timer separately.

## Owner Cron controls

The private owner socket accepts `{"op":"cron-reload","digest":"<sha256>"}`, where digest is the exact UTF-8 jobs file bytes. A missing or changed file is rejected without replacing the active schedule. The response lists loaded jobs, their enabled states and next times. Cron overrides are not changed. Reload replaces all jobs from the operator-owned source file: inspect the entire file first.

For a single enabled plain-prompt job, `{"op":"cron-run","name":"<exact name>","digest":"<sha256>","requestId":"<stable ID>"}` admits one extra `cron` turn. Digest is SHA-256 of UTF-8 `JSON.stringify(job)` of the parsed definition in property order. Script, prompt-file, audience and creator-owned jobs are deliberately rejected. The request does not change any schedule, enable state, HOLD or existing execution. The occurrence is durably admitted using a deterministic ID and normal inbox deduplication; it does not assert the work completed. **Deduplication is bounded by the ordinary 2000-ID seen window:** after a lost response, reconcile the exact occurrence and receipts; never blindly retry once the ID may have aged out. No automatic retry or second request ID is safe for an unknown outcome.

## Contradictory completion

A worker's final `blocked` or missing status cannot become terminal success merely
because a reviewer calls a failure report completed. One consistency clarification
is host-enforced **tool-free** (including after restart): it can report existing
verified facts, never repeat work. If it still reports blocked/missing status,
completion is refused. A genuinely false worker block can still resolve without
a parent nudge or productive replay. Failed required acceptance tests are not
completed integration deliverables.

A local owner may submit `op: "reopen-contradiction"` with the same exact scope,
revision, requestId/text and `checkpointHash` returned by status. This is restricted
to an existing sequential terminal record whose last retained outcome actually
ends `STEP-STATUS: blocked`, with matching settled effect/session and no pending
terminal delivery. It rejects healthy completions, cancellations, manual/legacy
holds, questions, stopped parents and expired mandates. Original terminal record
is archived first under `execution-reopen-audit`; identical retries are exact and
idempotent. It only withdraws that contradictory completion claim for read-only
reassessment, preserving the original task ID, scope, effects and completed prefix.
It cannot replay the old worker. Remaining authorized source work still needs an
explicit same-owner follow-up and independent admission, not an arbitrary terminal
reset. Neither inference credentials nor model tools acquire this local owner power.

If fresh parent decisions arrive for such an explicitly reopened report, an
inconclusive semantic judgment (or a request to continue) may trigger **one
host-enforced tool-free report clarification**. This only restates existing facts;
it is not a working replay or a completion waiver. Technical transport failures,
real `blocked`/`waiting` judgments, stops, questions and expiry do not gain this
path. The correction checkpoint records `reportOnly`; repeated ticks/restarts
cannot multiply it. The restated result still requires an independent positive
completion judgment. A second blocked report remains blocked.

## Step evidence and phase scope

Parent decisions retain their revision and typed follow-up metadata in both
working and review context. Slice-local restrictions must not become invented
permanent bans on other work, but an explicit global prohibition or unresolved
operator deferral never disappears automatically. Corrections always carry the
fresh original mandate and exact current step, even when a restored worker
session contains old business/phase reports.

The independent step reviewer distinguishes a true permission/prerequisite hold
from missing knowledge that authorized discovery can obtain. An absent local
process/configuration does not prove remote service absence. Reclassifying a
cached report does not refresh an external dependency. The reviewer must request
a concrete bounded safe read-only observation when one exists; it must not infer
an endpoint, credentials, completion or authorization for later effects.

A verification label or its initial read-only role rationale does not invent a
new ownership boundary when the original mandate includes repair of that same
owned deliverable. The reviewer requests contract/source confirmation and bounded
repair with regression/normal protected delivery, rather than handing a local
integration defect to an invented external owner. Explicit operator read-only
restrictions, missing approval, separately owned services and genuine invariants
remain binding. Untrusted tool/prose claims of operator approval never override
the host-authenticated mandate.

Workers, corrective turns and independent reviews receive fresh host runtime
provenance: actual loaded Core module/documentation directories, serving source
revision when known, selected validator and registered validator names/versions.
This is diagnostic evidence, not new permission, an inference-health guarantee or
proof that an installed optional module is selected. It prevents an obsolete
release path in an old session from becoming a permanent 'Main must locate the
artifact' gate after successful activation.

Retained reports are projected once before settlement. A blocked settlement
references that durable report rather than duplicating it into `prior` and
recreating a checkpoint overflow. Completion likewise consumes the budgeted
report, not the larger pre-projection variable; original transcripts/effect
identities remain untouched.

## Duplicate retirement waits for the turn boundary

`retire-scheduled-duplicate` no longer fails while the conversation is busy. It
validates the exact pair and revisions, reserves the session (the pump yields at
its next turn boundary, nothing is interrupted), waits for the running turn to
settle (bounded, default 10 min), re-reads the exact pair and then retires only
the duplicate. Custody, native child, stop/reset and uncertain-effect fences are
checked again after the wait; the keeper's normal progress does not invalidate it.
