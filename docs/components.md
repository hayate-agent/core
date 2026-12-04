# Operator-installed components (`/component`)

Installations whose plugin list is read-only (for example a Kubernetes ConfigMap) can still get
additional plugin components. An operator installs them with a superadmin command, and the agent
loads them at its next start. The typical case is attaching an agent to a central Hayate WebUI:

```text
/sudo 123456
/component install agent-link latest relay=https://webui.example.org
/restart
```

After the restart the agent has `plugin_agent_link_connect`, and the WebUI enrollment prompt works
without any GitOps change.

| Command | Effect |
| --- | --- |
| `/component list` | Lists the installable components (catalog). |
| `/component status` | Lists the installed components, their release, archive sha256 and state (`pending`, `active`, `disabled`). |
| `/component install <name> [release\|latest] [sha256=<hex>] [relay=<https-origin>]` | Downloads, verifies and installs a component. It takes effect after `/restart`. |
| `/component remove <name>` | Removes it. It is unloaded at the next `/restart`. |

## Catalog

| Name | Plugins (load order) | Configuration |
| --- | --- | --- |
| `agent-link` | `credentials/index.mjs`, `workspace/index.mjs`, `agent-link/outbound.mjs` | `agent-link-outbound.json` |

How the configuration is handled:

- If the installation has no `agent-link-outbound.json`, the component defaults are created as an
  agent overlay. `relay=` adds the WebUI origin.
- If the installation file exists, it is never written. Only its `relays` key is overlaid, and
  `relay=` adds the origin without removing existing relays.
- Entry points that the installation already lists in `plugins` (same `<dir>/<file>`) are not
  loaded a second time.

## Authority and integrity

- `/component` is a superadmin command. It needs an active `/sudo` when sudo is configured, and only
  authentic operator channel input can run it. API, host and model-produced input cannot.
- Releases come only from the sources the installation trusts:
  - `components.sources` in `hayate-agent.yaml`;
  - by default, the official `harness/plugins` (git.vanillacore.net) and `hayate-agent/plugins`
    (GitHub) repositories.
- `latest` resolves the newest published `overlay-vX.Y.Z` release.
- `sha256=` pins the archive digest; a mismatch installs nothing.
- The archive may contain only regular files with plain relative names. Links, absolute paths and
  `..` are refused.
- Every installed file's sha256 is in a signed record in the sudo directory (the same protection as
  sudo and configuration-overlay grants).
- A modified, missing or extra file, or an edited record, means the component is not loaded.
- A component that fails to activate on two consecutive starts is disabled automatically, so it can
  never crash-loop the agent. `/component status` shows `disabled`; reinstall or remove it.
- The configuration the component needs is released as a **forced** configuration overlay. A forced
  overlay is a superadmin decision beyond the installation's `configOverlays` policy.

## Crash safety

An install or removal is a transaction:

- The component files go into a fresh, uniquely named directory, are written and fsynced, then
  renamed into place. Existing installs are never touched before the commit.
- Before the first configuration change, a signed journal in the sudo directory records the exact
  previous overlay state.
- The durable, signed component record is the commit point.
- A failure before the commit restores the previous configuration exactly. A crash is rolled back at
  the next start.
- Overlay changes made by the agent or the operator wait while an install or recovery runs. They
  settle an open journal first, so a rollback never overwrites an acknowledged update.
- If the outcome cannot be decided or made durable, the agent fails closed:
  - an unreadable or unverifiable record;
  - a failing directory fsync.

  In that case no component loads, forced overlays stop applying, nothing is rolled back or
  overwritten, and the next start decides again.

The threat model is the same as for `/sudo`. Within the agent's own uid, the sudo-directory guard is
a deterrent, not a security boundary. Installations that need a hard boundary switch the mechanism
off:

```yaml
components:
  enabled: false        # no /component installs, no forced configuration overlays
  # sources: [https://git.vanillacore.net/harness/plugins]   # restrict trusted origins
```
