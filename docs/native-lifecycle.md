# Native lifecycle: bounded restart and source updates

## Restart is not business completion

`/restart` (`/reload`) and the host-owned `plugin_software_update` tool use the
same restart request. Operator command authorization is unchanged. API inference
credentials do not gain a new privileged restart endpoint.

The host immediately fences new input and stops periodic producers. Dispatcher,
review workers and report-processing owners are told to stop concurrently. Active
turns receive a bounded grace period, then checkpoint/abort; queued work, manual
pause flags, original task identities, deadlines and uncertain-effect receipts
remain durable. Delivery failures do not cause the command to wait indefinitely.
All shutdown phases, snapshot retries and cleanup share **one absolute budget**:

```yaml
lifecycle:
  restartTimeoutSeconds: 60  # default; integer 1..3600
  agentRestart: false       # true grants standing restart authority to model turns
loop:
  drainSeconds: 60          # upper bound on turn grace, clipped to total budget
```

The total budget includes reserved checkpoint/cleanup time, not a fresh 60 seconds
for every component. The process owner never releases the Home lock while the old
runtime can still write. If the final checkpoint cannot be confirmed, shutdown
reports failure and retains the previous durable inbox rather than claiming that
new work was saved. A restart budget is not a guarantee of provider/network
readiness by that exact deadline.

The foreground launcher stays outside the runtime and waits for its exit before
starting the replacement. Exit 75 requests a restart. Direct `node dist/cli.js run`
and `npm start` establish the same owner, so a native service with `Restart=no` or
launchd `KeepAlive=false` still supports `/restart`. Supervisor SIGTERM stops the
owner and its runtime without respawning during a pointer handoff. Disconnecting
from the owner checkpoints gateway work too; it is not a user cancellation.

The launcher arms an independent shutdown watchdog only on the runtime's shutdown
fence or a supervisor stop signal, never on a prepared update or a slow turn.
If the runtime is stuck even inside native exit, the launcher sends `SIGKILL` to
that child after the configured budget plus a two-second exit margin. It still
waits for process close. Only a watchdog kill **after** the runtime confirmed its
restart checkpoint follows the exit-75 path, including normal update verification.
Without confirmation the owner reports failure and leaves recovery to the service
supervisor; an operator stop never triggers a replacement. Look for
`[lifecycle] shutdown watchdog` in the launcher log.

## User-visible readiness after restart

After outbound channels authenticate and startup/session recovery completes, the
new runtime sends one durable status message to the configured home channel (or
the selected local TUI conversation):

> ✅ shikamaru: Neustart abgeschlossen – wieder bereit.
> Softwarestand:
> Core: 0.1.253 · abcdef123456
> Plugins (Core-Bundle): 0.1.253 · 224bf11abcf6
> Web (mitgeliefert): 0.1.0 · a03e5d2622cd
> Web (separates Paket, installiert): 0.2.1 · 641c14b3193c

The first start says “Gestartet und bereit.” instead. Version numbers and short
source revisions are shown for each installed component. Native Git builds resolve
only exact tags or tags on the installed commit's checked-out first-parent history.
Unreleased commits use `+dev.<commit>`; missing tags use an explicit source-build
label. A newer unrelated release is never reported as installed. Tag lookup is
bounded and optional at build/install time, never a startup network dependency or
an update/restart gate.

The bundled Plugins adapters have no independent whole-bundle release version:
they are released with Core, so that line explicitly says **Core-Bundle** and retains
their own locked Git revision. Independent `overlay-v*` releases do not relabel the
built-in adapters. The local bundled Web gateway reports its hash-locked package
version; a separately installed Web frontend package has its own line/version and
is not claimed to be running just because it was downloaded/built. `/version` and
authenticated `/v1/capabilities` expose the same installed component metadata.
Older images without provenance say that version data is unavailable rather than
inventing a value. This applies to command/tool restarts, native updates,
service restarts and container replacements; it is not an old-process scheduling
acknowledgement. Failed startup or shutdown during startup never claims readiness.

The message uses the persisted outbox and stable delivery ID, so transport retries
do not rerun the restart or ask a model to produce the notice. A delivery-only
session prevents busy, paused or context-blocked business conversations from
holding the status behind a working turn. Task identity, authority and pause state
are untouched. With no configured home, exactly one unambiguous persisted user
channel/room is used (not old API runs, worker destinations or historical threads).
No broadcast to multiple historical rooms is performed. With no recipient or
ambiguous rooms, readiness is logged locally only; configure `home_address` or the
gateway home to select the intended notification channel.

## Native source updates

Native installations enable hourly checks and automatic installation by default:

```yaml
softwareUpdates:
  enabled: true
  autoInstall: true
  checkEverySeconds: 3600
  sources:
    core:
      repository: https://github.com/hayate-agent/core.git
      branch: main
    plugins:
      repository: https://github.com/hayate-agent/plugins.git
      branch: main
    webui:
      repository: https://github.com/hayate-agent/webui.git
      branch: main
```

Mutating tool calls require the active authenticated operator conversation, or
standing authority from trusted configuration: automatic installs when enabled,
and autonomous model restarts only with `lifecycle.agentRestart:true`. API-only
and foreign worker turns cannot borrow another conversation's operator authority.

These are trusted per-agent installation settings, not model-writable local
settings. Git uses the operator's existing credential/SSH helper; URLs containing
HTTP credentials or command fragments are rejected. No token is included in
status messages. Git/npm run without a shell and have finite deadlines.

For internal deployments override **all three** sources explicitly, for example:

```yaml
softwareUpdates:
  sources:
    core: {repository: 'https://git.vanillacore.net/harness/core.git', branch: main}
    plugins: {repository: 'https://git.vanillacore.net/harness/plugins.git', branch: main}
    webui: {repository: 'https://git.vanillacore.net/harness/webui.git', branch: main}
```

**There is no pair gate.** Updates are never blocked, delayed or annotated because of a
CI status of the Plugins/WebUI pair. The former top-level `pairQualification` block is
retired: it is still accepted so existing `hayate-agent.yaml` files load, but it is
ignored and can be deleted.

Compatibility between Core, Plugins and WebUI is negotiated at runtime: components
announce their features and capabilities, and clients offer only what the other side
announces (older agents simply get no panel or control for a feature they lack).
A red CI on the newest commit must never freeze a fleet on an old release.

The external foreground owner does the source/build work, not a Main or Dispatcher
turn. Commands return a durable scheduling receipt before installation can stop
the requesting turn. A busy task, ongoing monitor or queued job is not an update
admission dependency. The first scheduled check occurs after the configured
interval; `/update check` checks immediately.

- `/update status` includes software status and local-overlay status.
- `/update status software` inspects only the external native owner.
- `/update check` checks sources and reports availability without installing.
- `/update install` prepares, validates and requests a bounded durable restart.
- `/update apply skills|cron|all` retains its local-overlay behavior.

From a terminal on the same machine, `hayate-agent update status|check|install [--home <dir>] [--json]`
drives the same owner without a chat session. The running foreground owner serves it on the private
socket `<home>/software-updates/control.sock` (mode 0600 in the owner-only directory; access to it is
equivalent to access to the agent home). `install` only approves an already prepared release, exactly
like `/update install`, and the restart still waits for idle. With the agent stopped, `status` prints
the last retained `status.json`; `check` and `install` need the running agent.
- `plugin_software_update` exposes `status`, `check`, `install`, and `restart` for
  operator-authorized agent maintenance; agents need not invent shell updaters.

A software notice goes to the configured/persisted home address (and local log).
With `autoInstall:false`, the notice asks for `/update install`. Disabling automatic
installation does not disable an explicitly approved install. With `enabled:false`
no new code preparation is scheduled. Prepared automatic updates do not gain
operator approval merely from a process restart or a policy change.

### Preparation and selection

All three exact Git heads are captured as one plan, cloned into a new private
`<home>/software-updates/releases/<id>` installation and checked out by exact
revision. Existing operator worktrees, dirty files, credentials and agent state
are never updated/reset/deleted. Core and WebUI dependencies are installed and
built. Runtime entrypoints and required native dependencies are checked locally.
Development test suites run in release CI, not inside the agent's updater and
not as a prerequisite for a restart.

Core's immutable bundled-plugin hashes remain authoritative. Internal sources can
fetch their locked Plugins revisions; public fresh-history snapshots use Core's
vendored, hash-locked plugin/asset sources instead of trying to fetch private
ancestry from GitHub. The independent latest Plugins checkout is retained as part
of the installation. Neither lock is silently rewritten.

Only after validation does the owner request restart. By default an automatically prepared or
approved update prefers to restart once no turn is
running, no input is waiting to start and that idle state has held for 5 s. If no
such moment occurs within the maximum idle wait (default 5 min), it restarts with the
usual bounded drain. If the dispatcher still owns work at the deadline, it first stops
claiming queued work. Active steps get up to 60 additional seconds (plus polling latency)
for a cooperative checkpoint. A handoff ends this grace early. Otherwise the gate requests
the same bounded, durable shutdown as an explicit restart, even if a worker is still busy.
This is not a forced activation: the launcher still requires the restart receipt and old
process exit. Normal recovery applies; an unknown effect is not permission to replay it.
Raising the wait beyond elapsed time or enabling idle-only during grace releases the claim
fence. Repeated prepared notices do not reset either deadline.
Explicit `/restart` stays immediate.

For long-running hosts set `updates: { requireIdle: true }` in `settings.local.yaml`.
This live override protects running turns and dispatcher claims, submissions and deliveries,
including validation outside a chat turn. The timeout (even 0) only warns once. A prepared
update can remain pending indefinitely until five seconds of idle or an explicit /restart.
Durable queued dispatcher records alone do not prevent restart. Removing the override restores
the original timeout for waits without dispatcher activity, including elapsed time.

The default maximum idle wait is configurable (0–3600 s, 0 = restart immediately). A runtime
change also applies to an update that is already waiting:

- installation: `updates: { idleWaitSeconds: 300 }` in `hayate-agent.yaml`
- runtime override: `updates: { idleWaitSeconds: 120 }` in `settings.local.yaml`
- chat: `/update idle-wait` shows it, `/update idle-wait 2m` or `/update idle-wait 120` sets it,
  `/update idle-wait reset` restores the installation value (admin + superadmin)
- WebUI: agent menu → *Update restart…* (plugins expose it through `api.agentSettings`) **Only after the old runtime
exits** does it commit `selected.json` and start Core from that installation.
The selection includes all three component paths/revisions for consumers. A
separately supervised WebUI service or custom external plugin module must use the
selected installation in its own launch configuration (for example
`WorkingDirectory=<home>/software-updates/current/webui`); this mechanism does not
silently rewrite or restart unrelated services. For an **activated** agent WebUI
(`gatewayPlugins.webui.module` set and not disabled), configure
`softwareUpdates.webuiRestart` as an argv list, for example
`[systemctl, --user, try-restart, hayate-webui.service]`. After `selected.json`
and `current` are committed, the owner runs it once without a shell. A disabled or
unactivated WebUI is never restarted. A restart failure keeps the new Core
selection and is reported in `/update status software`.

Processes started from a release (the standalone PI WebUI gateway and its
detached PI brokers) publish `software-updates/leases/<component>-<pid>.json`
naming that release. Pruning never removes a release held by a live lease
(leases of dead PIDs are dropped), so a running gateway cannot lose its code.
When a live `webui` lease names an older release than the new selection,
`softwareUpdates.webuiRestart` is also run for that separately supervised
gateway; it then starts from `current` and its old release becomes prunable once
no live lease remains. Without a configured `webuiRestart`, the owner derives the
restart from that lease itself: when the lease holder runs as a systemd **user**
service of the same user (read from `/proc/<pid>/cgroup`), it runs
`systemctl --user try-restart <unit>` once after `selected.json` and `current` are
committed. The owner's own unit, scopes, system units, other users and processes
without a supervising service are never touched. So every automatic activation -
Core-, Plugins- or WebUI-only - reaches the served frontend without host-specific
restart wiring; a gateway already serving the selected release is not restarted.
An explicit `webuiRestart` stays the only restart when configured. Without such a
lease, behaviour is unchanged. Core's bundled plugins are active
with the replacement Core process.

Preparation/status receipts survive owner restart. Interrupted preparation may be
retried in a fresh private directory; prepared code is not rebuilt blindly. A
failed build does not change the active selection and does not create a permanent
busy hold: a later explicit install or scheduled check can retry. An external
service owner replacing the base installation supersedes a selector bound to the
old base, preventing an old self-update from pinning/downgrading that replacement.
Source installs report the package version and exact Git revision; they do not
invent a published release number for an untagged branch head.

## Progress-based execution liveness

Retained-task semantic uncertainty is not a provider outage. After three assessment
attempts ending in an explicit unresolved question, automatic inference pauses even
if the question is rephrased. Assessment uncertainty and closure gaps stay on
the open order, never as unsolicited questions or /orders commands in chat.
New operator input can re-arm read-only assessment. Legacy exhausted
uncertainty is held before another model call, with evidence retained. Technical
failures and generated placeholder uncertainty retain read-only retry ownership
with bounded backoff; attempt counts never turn an outage into a semantic stop or
admit productive replay. No result is discarded or promoted to completion. This
also applies to scheduled occurrences and held-child assessment.

Task depth and bounded evidence storage are not lifetime work limits. Main keeps
256 recent progress identities and continues while tracked source bytes or an
independently verified novel milestone advance. Repeated observations, timestamps,
status polls and unchanged tests do not earn credit. Repeated observations trigger
an independent evidence-bound review, not a hard twenty-turn veto. That review
must cite concrete retained evidence and explain why the exact next action is useful
rather than replay. It can admit a diagnostic or alternative step without fabricating
a milestone or resetting the counter. Reusing the same evidence/justification in the
same stagnation episode holds the incomplete result for reconciliation. Missing or
failed review is a technical non-decision, not proof of futile work.

A newly completed, task-bound worker result is independently assessed even if
its parent previously reached an arithmetic hold. A novel independently verified
milestone receives progress credit; a useful independently justified next action can
receive one execution admission without credit. Status polling and receipts alone
never supply either. Refusals, explicit blocks, stops, expiry and operator holds
remain enforced. No worker effect is replayed.

Plan outcomes, not setup reports. Routine baseline, skill and project-rule checks
belong to the implementation and its tests. In a fresh linear plan a planner-only
`preparation` role is folded into the following worker before preflight, retaining
both tasks and evidence. Parallel plans must inline setup. Existing checkpoints,
independent investigations, real approvals and deployment gates are not rewritten.

A correction transitioning to complete is assessed immediately. A disputed first
completion following progress at the stagnation threshold receives one durable
read-only reconciliation, not worker replay or progress credit. Technical failures
still back off; repeated unverified corrections and unchanged gaps remain bounded.
A long sequence of successful tools does not trigger steering or a forced report.

A pending parent decision fences tools until reconciled, without claiming the
operator stopped the task. An automatic coordinator can offer the recovery plugin
fresh evidence once for its own inactive assessment hold (including a prerequisite
of its own graph). Host notices stay node-bound. The plugin and store still check
authority, transcript completeness, evidence identity and recovery policy. Manual
pauses, expired mandates and unresolved effects cannot be bypassed.

Native `bash` operations default to **120 seconds per command**, not per task.
Intentional longer builds can supply an explicit finite `timeout` in seconds.
Timeout is a failed tool result, not task completion/cancellation or rollback:
inspect actual effects before retrying and narrow recursive searches. SDK process
group cleanup and normal approval/ownership/tool guards remain unchanged.

## Containers and existing deployment owners

Containers keep native Git/npm installation disabled: their image belongs to
GitOps or another deployment owner. `/restart` still restarts the runtime inside
the existing image. An operator can explicitly disable native checks for an
externally maintained native installation as well.

The passive authenticated capabilities include `features.durable_shutdown` and
`lifecycle.restart_timeout_seconds`. Existing authorized Linux/macOS service owners
can use the runtime's bounded SIGTERM checkpoint instead of demanding that all
business work become idle first. They still verify agent identity, exact unit/PID,
old-owner exit and publication/readiness. Unknown/legacy runtimes retain their
existing admission/bootstrap protections; no error-message-based bypass, forced
kill, lock deletion or uncertain side-effect replay is introduced.
