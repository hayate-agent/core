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
starting the replacement. Exit75 requests a restart. Direct `node dist/cli.js run`
and `npm start` establish the same owner, so a native service with `Restart=no` or
launchd `KeepAlive=false` still supports `/restart`. Supervisor SIGTERM stops the
owner and its runtime without respawning during a pointer handoff. Disconnecting
from the owner checkpoints gateway work too; it is not a user cancellation.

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
# Required for NEW preparation/activation when the agent WebUI is enabled.
# TOP-LEVEL key, never inside softwareUpdates (see rollout order below).
pairQualification:
  api: https://git.vanillacore.net/api/v1/repos/harness/webui
  publisher: harness-promotion
```

The installed owner reads the public Forgejo status for the exact WebUI commit,
requiring context `hayate-pair-v1/plugins-<full Plugins SHA>` and the configured
publisher. Both source repository URLs must match that authority's namespace;
there is no candidate-chosen verifier or self-certified `prepared.json` evidence.
The configured publisher is trusted to run exact-pair acceptance in release CI;
a syntactically matching Actions link is not an independent workflow attestation.
The central integrator additionally checks private workflow metadata. No publisher
credential or browser suite is installed on native agents. Forks/other providers
need their own supported qualification authority; GitHub defaults alone do not
supply one. Composed variants are refused until payload-specific qualification exists.
Core's Plugins lock must also equal the qualified external Plugins revision;
vendored payloads are refused by this source-only gate. Neither an older locked
revision nor vendored bytes may borrow evidence for the latest external checkout.
Align Core's lock through its normal reviewed refresh before activation. A separate
qualification for multiple/composed payloads is not implemented by this verifier.

Missing policy, unavailable evidence, wrong sources/revisions or a non-success
latest status block preparation and fresh activation. The owner checks again at
explicit install and after the old child exits. If that final check fails, it
retains and resumes the last-good selection; already-selected boot remains offline
and does not require CI.

**Rollout order (bootstrap limitation).** The `pairQualification` block is a top-level
configuration key because launchers that predate this change reject unknown keys inside
`softwareUpdates` before they delegate to the selected installation, which would stop the
agent from starting. They ignore unknown top-level keys, so the block may be added at any
time without affecting an older launcher or runtime; do not nest it under
`softwareUpdates`. The first activation of the enforcing Core is performed by the old
owner, i.e. **it is not covered by this gate**; verify that one release by hand. Until the
enforcing Core runs and the block is present, every further update of a WebUI-enabled
agent stops in status `failed` with an explicit "authority is not enrolled" detail and
keeps the current installation. Agents without an enabled WebUI are unaffected.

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

Only after validation does the owner request restart. **Only after the old runtime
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
selection and is reported in `/update status software`. Core's bundled plugins are active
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

Task depth and bounded evidence storage are not lifetime work limits. Main keeps
256 recent progress identities and continues while tracked source bytes or an
independently verified novel milestone advance. Repeated observations, timestamps,
status polls and unchanged tests do not earn credit. Twenty consecutive stagnant
turns still pause work visibly; restart alone does not reset that hold.

A newly completed, task-bound worker result is independently assessed even if
its parent previously reached that stagnation hold. Only a novel independently
verified milestone renews that parent's progress allowance. Status polling,
questions, failed workers, repeated receipts, refusals, explicit blocks, stops,
expiry and operator holds do not renew it. No worker effect is replayed.

Sequential workers can exceed twelve corrections of one step when the independent
step assessor identifies new satisfied acceptance outcomes with stable progress
fingerprints. Twelve consecutive corrections without such advancement still
require parent reconciliation; differing tool output alone cannot sustain an
unbounded loop. The short identical-result stall limit remains in force.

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
