# Core operator orders and optional plans

The Core task book is stored in the existing `executions.json` transaction ledger.
It is active in the production CLI even when Dispatcher is disabled. It is not a
Dispatcher strategy or a new background scheduler. SDK embedders explicitly opt
into `HarnessOptions.taskLifecycle` and supply the existing ExecutionStore.

## Background jobs

Hayate separates normal chat and API turns from managed work without requiring
agent configuration. The old `taskLifecycle.explicitChatJobs` setting is accepted
for compatibility but cannot re-enable legacy chat orders. Chat replies, feedback and status
questions still use conversation history and durable turn settlement and do not
create legacy operator orders. Explicit scheduled
work is unchanged. At startup, existing open chat orders are archived without
replaying them, marking the underlying work complete, or creating jobs from ambiguous
historical intent. Their sources, plans and receipts remain inspectable; they cannot
be restarted. `/orders` is no longer registered by the production CLI; the chat's
background job list shows only explicit jobs.
Topics/hashtags remain conversation references; crons remain separate triggers.

### Main chat work routing and validation

Main answers questions, status and small bounded work directly. Larger or multi-step
work that should start now goes to Dispatcher workers through `plugin_dispatch`
(`action=submit`, no task ID): the Dispatcher splits it into sub-tasks and selects a
complexity-appropriate role model (`simple`/`medium`/`high`) per step, so the chat
stays interactive. Deferred one-time work uses `plugin_background_job`, recurring work
uses crons, and planned or assigned work uses work items.

Every authenticated operator chat turn is independently validated against the
operator's own request. A completed, waiting or blocked verdict creates nothing.
Only when Main delegates or the validator names a concrete unfinished acceptance gap
does the host enroll one durable carrier (`turn:<hash>`) for exactly that input and
bind the turn to it. It is not a legacy chat order and grants no new authority. From
then on, worker results, admitted continuations, the acceptance-gap fence (an
unchanged gap is never admitted twice), the repetition budget (repeated reads,
timestamps and receipts are not progress), silent-turn and refusal stops and
evidence closure apply as for any task. Timed waits from a chat turn are rejected;
they belong to a background job or cron.

From an authenticated operator chat, the agent can use `plugin_background_job`
for deferred authorized work that belongs in the background. A request to check CI in
30 minutes uses a one-shot `delayMs` of `1800000`, not a cron. The host persists
the due time and originating chat, and admits the first job turn only when due.
The optional `/jobs run <task>` command starts an immediate job; the WebUI can
also offer job controls without requiring the operator to type a command.
`/jobs` lists jobs belonging to that chat; `/jobs show <id>` includes retained
outcome evidence and pending Dispatcher questions. Reply to an exact question
with `/jobs answer <id> <question-id> <text>`. `/jobs pause <id>` preserves an
idle checkpoint; if a turn or child is active, it refuses rather than aborting
and replaying it. `/jobs resume <id>` releases a pause, while `/jobs stop <id>`
cancels Hayate work and revokes child authority. That does not undo external
side effects or cancel an external CI run merely being watched.

`/jobs steer <id> <instruction>` records steering at a saved checkpoint;
answer a worker question directly when the worker is waiting for clarification.
An opted-in foreground turn does not need its own order. A background worker
must instead be admitted under the actual job. Ordinary API requests cannot
create jobs through the authenticated conversation tool.

## Authority versus technical completion

Each order has a stable agent-wide ID, a generation and revision:

- `operatorStatus: open | done | unresolved` is operator disposition.
- `technical.state` describes the observed result separately.
- The immutable original request and authenticated clarifications remain sources.

`done` with a technically blocked or incomplete result is valid. A validator,
restart, old session, wait timer or late child outcome cannot override it. Explicit
reopening creates a new generation; saved old admissions retain the old generation
and remain unusable. Task state is not stored solely in model/session history.

## Operator commands

```text
/orders
/orders all
/orders show <exact-order-id>
/orders done <exact-order-id>
/orders reopen <exact-order-id>
/orders start <exact-order-id>
/orders stop <exact-order-id>
```

On an authenticated WebUI/workspace chat (an input the host stamped as operator
surface), `/orders` lists only the orders bound to that chat. Messengers and the
console list every order. `/orders all` lists every order on every surface.
Open orders show what the agent is doing with them right now: `läuft`,
`eingereiht`, `wartet`, `aktiv`, `gestoppt` or `angehalten … – /orders start`
(open question, repetition hold, legacy hold).

`/orders start <id>` is a fresh operator authorization for exactly that open
order: it lifts the repetition/stall hold and the pending question and hands the
order to the ordinary independent assessment, which decides whether and what to
work next. No step is replayed; closed orders, expired deadlines and live workers
stay binding. `/orders stop <id>` ends the order's work (queued continuation,
running turn, its workers) but keeps the order open and visible; start continues
it, `done` closes it. Stop covers every chat carrying the order; if the order's
instruction was steered into another order's running turn, stop is refused
without change (use `/stop` for that turn). Both are idempotent per message,
serialized per order and audited on the task.
The same actions exist for the host owner on the private operator-control socket:
`{"op":"order-status","order":"<id>"}`,
`{"op":"order-start"|"order-stop","order":"<id>","requestId":"<unique>"}`.
`show`, `done` and `reopen` accept an exact ID from any chat; only the list is scoped.

These commands use the existing authenticated admin command path. `/tasks` retains
its historical `/agents` alias; it is not silently repurposed. Inspection shows
operator and technical status separately. Reopening creates a technical projection
in the requesting conversation; no old child effect is replayed or declared undone.

`plugin_tasks` is the model-facing Core capability. It lists/shows orders, proposes
plans, and can request close/reopen/clarify from current authentic operator input.
Natural-language lifecycle changes require a bounded, independent scope/intention
check, exact task/input revision revalidation, and real operator provenance.
A validator's suggestion or quoted historical instruction is not such provenance.
Commands remain usable when model review is unavailable. Model-facing cross-topic
inspection is restricted to the current conversation unless the host authenticates
the operator for broader inspection. Core storage itself remains agent-wide.

## Optional plan and presentation

Simple tasks do not need a plan. For multi-step work, Main can propose a plan using
`plugin_tasks` with `action: propose-plan`. Stable todo IDs include source IDs,
kind, state and supporting outcomes. The supported kinds include memory research,
skill research, source research, internet research, work, verification, skill
check, skill change and delivery.

Planned work must account for memory/skill/source/internet research and the final
skill check. An irrelevant or forbidden research category can be `omitted` with
an explicit reason. `done` and `omitted` require an outcome, not just a tool call.
A negative search or a grounded "no skill change required" can finish the relevant
step. Further skill changes become scoped todos, not an endless optimization loop.

Plan updates are proposals, not direct ledger writes. They are independently
checked against the request, clarifications and available tool/worker outcomes.
Successful turn settlement atomically commits the plan, technical outcome and
ordinary durable outbox entries. The committed checklist is pull-only in chat:
operators inspect it with `/orders show <id>`; plan edits are never pushed into
the conversation. API runs still receive it as nonterminal progress.
Failed/cancelled turns cannot adopt pending plan proposals. A new outcome cannot silently delete or
reopen an already settled todo. The original operator request still bounds scope.

The Core completion context for these orders includes the scoped original,
clarifications, plan, task-local retained observations and worker outcomes. It no
longer needs every old task or the conversation's recent unrelated topics merely
to judge one order. Existing prompt byte limits remain binding.

## Evidence-based self-closure

Operator decision (2026-11-23): an agent closes an open order itself when its result
is independently assessed as complete; the operator does not have to close it.

- Only the existing independent completion check (selected `completionCheck` provider,
  e.g. the TypeSafe Decision Model, with the configured model cross-check below its
  confidence floor) can close. A worker's or Main's self-report never does; uncertain,
  unavailable or `continue` verdicts keep the order open.
- The closure is recorded as a separate `evidence-close` receipt (not `operator-close`),
  with the assessed result as technical evidence. `/orders reopen <id>` remains available.
- Schedule occurrences, Dispatcher/subagent sessions, orders with live child work and
  stale revisions are never closed this way. Open plan todos block closure unless later
  authentic operator input in the same conversation exists.
- A foreground chat reply already is the single message. A background closure sends exactly
  one notice; there are no reminders. API run orders are owned by their run result (the
  completion check does not assess source `api`) and are never self-closed; API input still
  triggers the recheck of other orders below.
- Later authentic operator messages of the same conversation (stored on other orders) are
  included in each order's assessment evidence as `laterOperatorMessagesSameConversation`:
  they can complete, narrow or supersede an older order, never widen it.
- When a new operator message arrives, other orders' already admitted continuations are
  withdrawn (not run) and go through one read-only reassessment that sees that message,
  instead of blindly resuming. No effect is replayed or revoked.
- Unfinished todos keep their title. A todo cannot be retitled as a rolling cursor
  (for example `TEST-266` -> `TEST-267`); settle it with an outcome and add a new todo.

## Inactivity policy

No timeout is invented by a model or hardcoded as a default. Operators may set:

```yaml
taskLifecycle:
  inactivityMs: 172800000 # example only: 48 hours
```

The minimum is 60,000 ms. Only genuine operator lifecycle input updates the order's
operator-activity clock; worker/validator outcomes do not. Explicit schedule-created
orders are exempt from this chat-inactivity disposition. Each scheduler occurrence is a separate scoped order: closing one occurrence does not disable the registered cron job or reopen the old order. Pause or disable the cron job explicitly to stop future occurrences. A close due to inactivity
preserves technical evidence and records its separate reason; it does not claim
successful work. Detailed recurring-series generation policy remains separate
from individual schedule occurrences.

## Retired conversation scopes

When an integration is removed (for example a channel plugin), its conversations can still hold
open orders that nobody can answer, continue or close there, yet every tick re-examines them.
The operator lists such scopes explicitly:

```yaml
taskLifecycle:
  retiredSessions: ["api:paperclip"] # channel:name; matches that key and every key below it
```

An open order is closed only when ALL its conversation bindings fall into a listed scope; an
order also bound to a live conversation stays open. The close is an `operator-close` receipt with
source `operator-config:taskLifecycle.retiredSessions` and the scope as reason. Nothing is deleted:
the order, its sources, technical evidence and receipts remain, and `/orders reopen <id>` restores
it. A tick with nothing to retire neither copies nor rewrites the ledger. Nothing is inferred from
a missing plugin; only the listed scopes count.

## Durable page reuse

The serialized ledger writer stages immutable task-book pages before publishing
its root. It may reuse a page it already made durable in this process only after
a fresh ownership/mode check and exact device/inode/size/nanosecond timestamp/
mode/owner/group/link-count match. This avoids rereading and fsyncing every old
page for each unrelated execution or conversation update. Cold hydration is not
a durability receipt: the first writer stage still verifies and fsyncs existing
bytes. Changed identities cross that same barrier again; failed verification
never refreshes the cache. Missing known pages, unsafe paths/permissions and
owner-read-only directories still fail closed. The root publication, writer
serialization, revocation/stop/HOLD checks and effect-replay rules are unchanged.
This is storage I/O reuse, not a prompt/token gate or a semantic completion claim.

## Upgrade boundary

Historical session tasks without a Core binding are imported as `unresolved`, not
silently presumed still wanted and not silently marked technically successful.
Existing child ancestry is bound to those held orders. Operator inspection and an
explicit reopen decide which work should continue. Existing generation-bound
orders retain their state after restart/session replacement. Unbound legacy worker
claims fail closed in the production execution store.

This deliberately changes historical auto-resume behavior. Review the held order
inventory during upgrade; do not automatically reopen all of it. No live task
migration or rollout is performed by source tests.

## Current boundaries

This is a first implementation, not a claim that all semantic bookkeeping is
solved. Natural-language association uses an advisory model and explicit Core
revision/provenance gates; ambiguous association is rejected. The current tools
allow explicit operator-backed clarification/attachment, rather than guessing that
all similarly worded requests are the same topic. There is not yet an external
shared package consumed by Pi. Automatic validator-authored plan patches and
registered cron-series reopening contracts require further integration; validators
currently receive the plan and Main submits outcome-bound patches.
