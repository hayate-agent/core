# Hayate Agent

<img src="docs/assets/hayate-agent.jpg" alt="Hayate Agent" width="640">

**An AI agent for your terminal, browser, Matrix and Slack.** Work on code
interactively, pick up conversations later, or run Hayate as an always-on
assistant for scheduled tasks and longer projects. Matrix is bundled; Slack,
the WebUI and browser automation are optional, separately installed integrations.

Hayate manages conversations, task queues, scheduling and message delivery. It
uses [Pi](https://github.com/badlogic/pi-mono) as its current model and tool
runtime; no separate Pi installation is required.

## Get started

You need **Git and Node.js 22.19 or newer** with npm. Node 24 LTS is recommended.
Linux, macOS and Windows through WSL2 are supported.

```sh
git clone https://github.com/hayate-agent/core.git "$HOME/hayate-agent"
cd "$HOME/hayate-agent"
npm ci
npm install --global --prefix "$HOME/.local" .
export PATH="$HOME/.local/bin:$PATH"

cd /path/to/your/project
hayate-agent
```

Keep the checkout: the local installation links to it. Add the PATH setting to
your shell profile if needed. In the terminal interface, use `/login` to connect
a model provider and `/model` to choose a model. Existing Pi provider settings in
`~/.pi/agent` can be reused; custom providers are configured in `models.json`.

Ask Hayate to inspect a project, explain code, make a change or run tests. Use
`/help` to explore commands and `/sessions` to return to an earlier conversation.

## What Hayate can do

- **Code in the terminal:** streaming responses, tool activity, session history
  and configurable tools in a fullscreen interface.
- **Work across conversations:** keep independent conversations and durable queues,
  with explicit session selection and resumption.
- **Run ongoing tasks:** heartbeats, cron jobs, recurring loops and standing goals.
- **Delegate work:** route tasks to model roles and validate sequential steps
  before moving on. Models and reasoning levels are configurable.
- **Use a browser:** the independently installed [WebUI](https://github.com/hayate-agent/webui)
  provides projects, conversations and connected-agent management through the
  agent's backend API.
- **Connect through Matrix:** DMs and rooms, encrypted conversations, user
  allowlists, mention rules and tool-approval handling.
- **Connect through Slack:** the optional [Socket Mode gateway](https://github.com/hayate-agent/plugins/blob/main/docs/slack-gateway.md)
  supports DMs, mention-engaged channel threads, inbound files/images and outbound
  messages/files. Install it separately with a Slack app and compatible Core;
  it needs no public webhook endpoint.
- **Automate a paired browser:** the [browser-bridge plugin](https://github.com/hayate-agent/plugins/blob/main/browser-bridge/README.md)
  and [Browser Extension](https://github.com/hayate-agent/browser-extension)
  let the agent open pages, inspect the DOM and interact with task-owned tabs,
  including on another machine. Manual-install prerelease ZIPs are available;
  this is not a signed browser-store release.
- **Connect agents and PI hosts:** optional [AgentLink](https://github.com/hayate-agent/plugins/blob/main/docs/agent-link.md)
  connects Hayate agents; the WebUI's [PI adapter](https://github.com/hayate-agent/webui/blob/main/docs/CENTRAL-PI.md)
  pairs PI hosts over authenticated outbound connections while retaining PI's
  own runtime and history.
- **Integrate with applications:** an HTTP run API with streamed progress,
  optional MCP tools and trusted plugins for commands, channels and policies.
- **Make it your own:** `SOUL.md` for identity, `VOICE.md` for tone and skills for
  reusable procedures.

## Choose your interface and starting configuration

The terminal works without an initialization step. For an explicit profile:

```sh
hayate-agent init --home "$HOME/.hayate-agent" --cwd /absolute/path/to/workspace
# After enabling the desired gateways:
hayate-agent run --home "$HOME/.hayate-agent"
```

`init` creates a commented starter configuration and identity files, without
replacing existing files or installing plugins. A
[copyable starter YAML](docs/examples/hayate-agent.yaml) is included in Core.

Follow the **[terminal, WebUI, Matrix and dispatcher setup guide](docs/gateways.md)**:

| Interface / feature | Activation |
| --- | --- |
| Terminal | Run `hayate-agent`; use `/login`, `/model` and `/help` |
| Standalone WebUI | Follow the [WebUI setup](https://github.com/hayate-agent/webui#readme); install its compatible backend separately |
| Matrix | Bundled plugin; inject `MATRIX_HOMESERVER`, bot credentials and sender/room policy |
| Slack | Install the [Socket Mode gateway](https://github.com/hayate-agent/plugins/blob/main/docs/slack-gateway.md); provide app/bot tokens, select the module and configure conversation/access policy |
| Browser automation | Install Plugins' `browser-bridge`, its authenticated HTTPS/WSS backend and the separate [extension](https://github.com/hayate-agent/browser-extension#readme); pair and approve the device |
| AgentLink / PI hosts | Install the compatible backend/adapter and explicitly pair peers; see [AgentLink](https://github.com/hayate-agent/plugins/blob/main/docs/agent-link.md) and [central PI](https://github.com/hayate-agent/webui/blob/main/docs/CENTRAL-PI.md) |
| Dispatcher | Optional; verify backend concurrency, then enable `dispatcher` and restart |
| HTTP run API | Separately enabled with `API_SERVER_KEY` or a private loopback key file |

Core does not package the retired WebUI frontend. Do not expose an old legacy
listener to a network. The current [standalone WebUI](https://github.com/hayate-agent/webui#readme)
is a separate frontend with explicit TLS/backend configuration; install its
compatible authenticated backend from [Plugins](https://github.com/hayate-agent/plugins).
It does not replace Core's runtime, history or access-control policy. Matrix encryption requires persistent device
and crypto state. Supply credentials through your secret manager or environment,
never through a public configuration file. Use a supervisor for always-on use.

The default configuration does **not** start background dispatch, prescribe a
model/context size or grant remote operator rights. See the setup guide for
explicit admin/approver configuration and optional WebUI customization tools.

## Everyday commands

| Task | Commands |
| --- | --- |
| Start or resume a conversation | `/new` / `/reset` stop old conversation work before fresh context; `/title`, `/sessions`, `/resume` |
| Control current work | `/stop`, `/queue`, `/steer`, `/busy` |
| Schedule work | `/goal`, `/heartbeat`, `/loop`, `/cron` |
| Inspect nightly improvements (operator) | `/nightly`, `/nightly open`, `/nightly self`, `/nightly variant`, `/nightly shared`, `/nightly show <ID>` |
| Choose models and reasoning | `/model`, `/reasoning`, `/model-roles`, `/reload-models` |
| Manage context | `/compact`, `/skills` |
| Find help | `/help`, `/status` |

Nightly reports use recorded agent assessments, not independent proof of adoption.
Use `/nightly 2026-12-01` for a historical snapshot, `/nightly shared 2` for the
next page of upstream proposals or `/nightly unknown` for unassigned targets.
Delivery follow-up rotates through small batches in the authorized night window;
an unchanged delivery stage is offered once per night. Viewing a report runs no
model, grants no permissions and never activates changes on other agents.

Command availability depends on the channel and your permissions. Use
`/reload-models` after changing provider/model configuration and `/reload-skills`
after changing skills. `/restart` fences new input, checkpoints work within one
configurable deadline (default60s), then restarts and resumes durable work.
Native installations check configurable Core/Plugins/WebUI Git sources hourly
and update automatically by default. `/update` freshly checks sources and installs
an available update through the external lifecycle owner. `/update check` downloads
and validates a candidate without activating it or restarting, even with automatic
updates enabled. `/update install` activates only an already prepared candidate
(and reports an error if none exists); it does not fetch a newer revision.
`/update status` shows lifecycle status. `/status` includes installed component
versions, configured model/reasoning settings, gateway presentation settings and
session operating information, without credentials. Containers
keep image updates with their deployment owner. See [native lifecycle](docs/native-lifecycle.md).

## Configuration and safety

Agent state defaults to `~/.hayate-agent`. Set `HAYATE_AGENT_HOME` to use a separate
profile. An optional `hayate-agent.yaml` configures the agent, tools, scheduling
and model roles. Provider credentials live separately in `~/.pi/agent` or the
configured `PI_CODING_AGENT_DIR`. Back up both locations for persistent services.

**Work Items** is loaded by default, with an internal task list per agent home.
Ask the agent to list, create or update tasks. Todoist, Planner Basic and Jira Cloud
use explicitly configured connections in `work-items.json` and the credentials
plugin; default activation does not grant access to external accounts. Set
`workItems: false` in `hayate-agent.yaml` to suppress the bundled default. An
explicit Work Items entry in `plugins` continues to take precedence.

Tool approvals are off by default; enable them for tools that require human
confirmation. Plugins run as trusted process code, not inside a sandbox. Queue
persistence does not make external side effects exactly-once: after an interrupted
operation, reconcile its actual result before repeating it.

The Slack gateway is implemented in [Plugins](https://github.com/hayate-agent/plugins/blob/main/docs/slack-gateway.md),
not bundled or automatically enabled by Core. Its setup guide covers compatible
host capabilities, module selection, credentials and access policy; Slack workspace
administration does not grant Hayate operator rights. The
[standalone WebUI](https://github.com/hayate-agent/webui) and
[Browser Extension](https://github.com/hayate-agent/browser-extension) are likewise
separate projects. Published source or a prerelease download does not prove that
an integration is enabled in your installation.

## Documentation and related projects

- [Installation](docs/installation.md) — native CLI and background services
- [Gateway quickstart](docs/gateways.md) — terminal, WebUI, Matrix and dispatcher
- [Starter configuration](docs/examples/hayate-agent.yaml) — commented safe defaults
- [Configuration](docs/configuration.md) — providers, tools, identity and access
- [Sessions](docs/sessions.md) — history, resumption and storage
- [Model roles](docs/model-roles.md) · [Dispatcher](docs/dispatcher.md)
- [MCP](docs/mcp.md) · [Plugin API](docs/plugins.md)
- [Operations](docs/operations.md) — recovery, delivery and shutdown
- [hayate-agent/plugins](https://github.com/hayate-agent/plugins) — plugin adapters and backend services
- [hayate-agent/webui](https://github.com/hayate-agent/webui) — independent browser dashboard and presentation gateway
- [Slack setup](https://github.com/hayate-agent/plugins/blob/main/docs/slack-gateway.md) — app manifest, module installation, DMs, threads and files
- [hayate-agent/browser-extension](https://github.com/hayate-agent/browser-extension) — paired browser automation and manual-install prereleases
- [hayate-agent/deployments](https://github.com/hayate-agent/deployments) — deployment examples

## Contributing

Create a feature branch, add tests for your change and run:

```sh
npm ci --include=dev
npm run typecheck
npm test
npm run build
```

Open a pull request with the problem, the change and its verification. See the
[development guide](docs/development.md) for architecture and testing details.

## License

[Apache-2.0](LICENSE).
