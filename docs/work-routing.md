# Interactive work routing pilot

Default: off. This is a startup option for the sequential dispatcher, not a new strategy. Existing jobs, scheduled submissions, API overrides outside operator chat, worker pins, legacy direct routing and ongoing work do not opt in. Keep production off until the exact local model and service assignments have been reviewed. Do not copy fixture IDs into a live profile.

## Example for an isolated test host

Merge with the existing configuration, do not replace unrelated fields. Roles are administrator choices based on suitability, price and permitted data transfers. Role names do not prove locality, relative cost or a monetary cap.

```yaml
modelRoles:
  enabled: true
  roles:
    dispatcher: {model: lab/planner, thinking: low}
    validator: {model: lab/judge, thinking: low}
    simple: {model: lab/small, thinking: 'off'}
    medium: {model: lab/medium, thinking: medium}
    high: {model: lab/strong, thinking: high}
dispatcher:
  enabled: true
  strategy: sequential
  concurrentRequests: true
  routing:
    mode: observe
    profiles:
      - main: lab/premium
        coordinate: true
        routine: simple
        analysis: high
        workers: [lab/planner, lab/small, lab/medium, lab/strong]
        validators: [lab/judge]
      - main: lab/small
        coordinate: true
        routine: main
        analysis: high
        workers: [lab/planner, lab/small, lab/medium, lab/strong]
        validators: [lab/judge]
```

- Omit routing or set mode to 'off' with the profiles retained. 'observe' logs the candidate decision and role on eligible chat turns only. It does not submit work, read the target or probe a provider. 'active' runs the pilot. Restart after policy edits. Never enable with manual approvals, missing roles, unresolved restrictions or an unverified external endpoint. Hard currency budgets are not supported: unknown fields are rejected, not silently turned into cost estimates.
- Main and delegated assessment retries use the same host-authored format
  feedback for the previous technical failure. It is not a judgment about
  the work. The configured validator remains selected; a reviewer is not
  automatically promoted after format errors. An alternate already recorded
  by a previous version stays bound to its retained report.
- Optional per-profile `validatorFallback: { model: lab/second, thinking: medium }`
  requires the model in `validators` alongside the primary, outside Main and
  `workers`. It is pinned with new fixed reads and planned assignments. After
  two invalid-format legacy-llm judgments on the same step report and contract,
  the next due read-only assessment uses this exact preflighted pair. The
  six-attempt ceiling, evidence checks, decision provider, stop and deadline
  fences remain unchanged. No promotion on uncertainty, timeouts or rejection.
  Older bindings never inherit a new alternate. Revocation or unavailability
  holds the report; a worker is never replayed to repair a format failure.
- Profile matching uses the actual selected Main, including the operator/session choice. Unmatched Main models stay on the original path. During coordination the model sees only available dispatch, recovery, task and continuation tools. Skill lookup belongs to the worker; coordination cannot change durable rules. Main hands off a self-contained assignment with relevant conversation context, constraints, completed steps and remaining work. The host keeps the original operator message separate, with current steering and up to three prior operator messages from this conversation to resolve references and preserve restrictions. Planning, execution and validation see that wording independently of Main; an assignment cannot grant authority. Use a checklist for updates, decide to clarify the owning execution and recovery evidence to inspect it. Do not start a replacement. Without coordinate, free-form Main work uses existing permissions.
- New operator chat only, with one complete command: 'Prüfe config.json auf DEBUG', 'check config.json for DEBUG', 'Analysiere src/state.ts' or 'analyze src/state.ts'. The anchored grammar accepts only relative file names with an extension and no hidden or parent segments, additional clauses or options. Use trusted workspaces without concurrent filesystem substitution. The worker can use only read with the exact path; symlinks, hard links and other tools are denied. A successful read and independent verdict are required. On a coordinating profile an explicit main routine is also restricted to this read. No general shell, network, mutation, attachment or graph fast path.
- Planned work requires an allowed dispatcher role and the appropriate worker models. The host checks the graph join (medium) before starting branches. Profiled work does not accept a separate swarm proposal. The fixed path builds one normal PlanStep and retains standard authority, intent, review, recovery and delivery handling. Existing IDs and evidence are never a reason to start a second worker.
- Explicit validator model required. The default approved validator list is [main]. With legacy-llm use the existing completion/dispatcher settings. To permit the built-in TypeSafe providers, explicitly add typeSafe: {endpoint: 'https://decision.example/v1/systemone', model: 'judge'} to **each** applicable profile, matching the separately configured typeSafeDecisions exactly. Do not include credentials. The model validator remains required for uncertainty cross-checks. The binding stores a service fingerprint. A changed endpoint or role set is not a fallback. Profiled chat and workers skip working memory. Profiles govern dispatcher/model selection, not unrelated agent services (e.g. topic labels, context maintenance or third-party tools). A local-only host must also configure those services locally or disable them.

## Optional planning preflight

For coordinated profiles only, add `planning: {simple: none, medium: medium, simpleValidator: medium}` and a `typeSafe: {endpoint, model}` matching installation `typeSafeDecisions` (including a private bearerTokenFile there). Keep step validation and dispatch decision providers on legacy-llm when using JEV only for planning. Include the medium model in `validators` as well as `workers` if it is to check simple work. Omitting `planning` preserves existing behavior.

The read-only SystemOne choice is made before planning a new delegated assignment. `simple` allows `none` (one host step), `medium` or `dispatcher`; `medium` allows `medium` or `dispatcher`. Complex, unclear or unavailable classification uses the regular dispatcher. A plan already checkpointed is reused. Explicit coding requests in eligible operator chats go directly to the guarded dispatcher; other phrasing uses Main's coordination guidance. Conversation, explanations, comparing options and routine single-file lookups remain possible on Main. This is not a semantic classifier for every chat or an authorization decision. The classification and selected planner are visible in dispatch status. A single host step may use the approved medium validator; escalation uses the original independent validator. No classification changes an existing worker intent or permits effects outside the original mandate.

## Verification and rollback

In the isolated Core checkout with a sibling plugins checkout, run:

```sh
node scripts/test-local-review-plugins.mjs ../plugins test/dispatcher-plugin.test.ts test/dispatcher-status-bounds.test.ts
node --import tsx --test test/work-routing.test.ts test/dispatch-view.test.ts test/route-trace.test.ts test/dispatcher-sequential.test.ts
```

The development materializer does not change release pins. Publish and pin the companion plugin before packaging the integrated status display. Workspace status is optional; old adapters and old UI clients still work. A worker return is not proof of dispatch verification or closure of the operator task.

The local RouteTrace collector wraps a single isolated experiment (src/benchmark/route-trace.ts). Use run around ingress through verified delivery, then report with a trusted per-model price map (USD per million input/output/cacheRead/cacheWrite tokens and optional fixed USD per request). Elapsed time is wall time, not the sum of concurrent requests. Phase durations can overlap. A missing receipt, unsupported decision transport, missing price or interrupted observation means unknown cost, not zero. No permanent sink. Browser and Pi adapter observePhase callbacks use their own monotonic clocks; compare intervals, not absolute timestamps across processes. Tests alternate three paired fake runs. This is not a live benchmark, a budget enforcer, or a claim that the 20% latency goal is met.

To stop new admissions, disable routing and restart. Incompatible pending work is held, not reassigned: restore the exact approved configuration to finish it, or resolve under the existing authority. For safe rollback the execution ledger uses document version 3 while any routed rows are retained, including terminal rows. Older hosts must reject it rather than running unconstrained. Version 2 resumes after ordinary archival removes the last routed row. Never delete or manually downgrade the ledger, force compaction, or resubmit unresolved work. The sequential strategy stays at version 1.
