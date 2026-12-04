# Configuration overlays (read-only installation, operator-released agent changes)

Plugin configuration files in the agent home (for example `agent-link-outbound.json`) are often
read-only mounts (Kubernetes ConfigMap). The agent cannot change them, and it should not need a host
administrator for every small change either. Configuration overlays split the authority three ways:

| Layer | Owner | Where | What it decides |
| --- | --- | --- | --- |
| Policy | Installation | `hayate-agent.yaml` `configOverlays` (read-only) | Which top-level keys of which file may ever be overlaid. Absent or empty: nothing. |
| Release | Superadmin | `/config-overlay allow <file> [key...]` (needs `/sudo` when configured) | Which of those keys the agent may set now. `revoke` withdraws them. |
| Values | Agent | tool `plugin_config_overlay` (`status`, `show`, `set`) | The values of released keys. |

```yaml
# hayate-agent.yaml (installation, e.g. ConfigMap)
configOverlays:
  agent-link-outbound.json: [relays]
```

```text
/sudo 123456
/config-overlay allow agent-link-outbound.json relays
```

The agent then sets the key itself, for example
`plugin_config_overlay {"action":"set","file":"agent-link-outbound.json","values":{"relays":[...]}}`.
The value replaces that top-level key; `null` removes the overlay for it.

Guarantees:

- The installation file is never written. The overlay lives in `<home>/config-overlays/values/<file>`.
- Only keys in both the installation policy and the release apply. `configOverlays` is installation
  configuration like the rest of `hayate-agent.yaml` and is read at startup: a narrower policy
  applies from the next start. `/config-overlay revoke` applies immediately.
- Releases and their signing key are stored in `<home>/sudo/`, guarded from agent tools like the
  sudo secret. The signature rejects edited grants, and a grants file written elsewhere is ignored.

Threat model: the same as for `/sudo`. Inside the agent's own uid the sudo-directory guard is a
deterrent, not a security boundary; a deliberately evasive shell could restore an older grant file.
The hard boundary is the installation: `configOverlays` lives in the read-only `hayate-agent.yaml`,
and with `components.enabled: false` no key outside it can ever be overlaid (otherwise a superadmin
can force releases, see [Forced overlays](#forced-overlays)). List only keys whose agent-controlled values you accept
in that worst case (for example an extra relay origin, but not credentials or capability limits).
- `/config-overlay` accepts only authentic operator channel input. API, host and model-produced
  input cannot release keys.

Plugins read the effective file through `api.config.read(file)` and receive changes through
`api.config.onChange(file, listener)`. Plugins that still read the file directly see installation
values only.

## Forced overlays

A superadmin can also release keys that the installation policy does not list. Installing a
[component](components.md) does this for the configuration that component needs. Forced releases are
signed like other grants and shown by `/config-overlay status`. If the installation file is missing,
the forced overlay alone becomes the configuration. `components.enabled: false` in `hayate-agent.yaml`
disables forced overlays, so the installation policy is again the hard boundary.
