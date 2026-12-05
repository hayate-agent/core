# Transport-neutral agent header facts

Core registers the read-only `agent-lifecycle` v1 service before optional plugins.
Its `snapshot()` exposes only:

- actual loaded Core version/revision, not the updater's proposed release;
- process start time and previous process's loaded version/revision/start time;
- starting/running/restarting/stopping state;
- a bounded updater phase and timestamp, without source paths, journal details or credentials.

`agent-runtime.json` in the agent home retains the previous process identity.
The optional native updater's `software-updates/status.json` is projected every two
seconds. Container/deployment updates are recognized by a changed loaded revision
on the next start; Core does not infer a future container rollout from a candidate.
A prepared update is not reported as installed.

The Workspace plugin consumes the service and includes `lifecycle` in local
snapshots, conversation pages and authorized AgentLink stream discovery. Therefore
local WebUI and central HTTPS/WSS WebUI receive the same facts without Matrix.
Older Core/plugins omit this optional field; the UI still works without it.

The WebUI keeps the agent/project identity fixed and uses a six-pixel, nonanimated
connection dot with a textual accessible label and tooltip. Busy/idle, retry delays
and keepalive events never replace identity text. Lifecycle labels change only for
host lifecycle facts. Details show the exact revision and fixed start timestamp,
not a continually ticking uptime. Streaming chats refresh host metadata at most
once per fifteen seconds, independently from transcript recovery.
