# Shell waits

A conversation turn that sleeps in a shell loop (CI polling, `sleep 300; gh pr checks`) holds
the turn, its session and the operator's steering for the whole wait. On Raiden, 237 such calls
in three days blocked turns for 203 minutes.

Core refuses a `bash` call in a conversation session whose literal sleeps add up to more than
`waits.maxShellSleepSeconds` (default 60):

```yaml
waits:
  maxShellSleepSeconds: 60   # 0..3600, 0 disables
```

The estimate counts literal `sleep N[smhd]` and multiplies by enclosing literal loops
(`for i in 1 2 3`, `$(seq A B)`, `{A..B}`); `while`/`until` count 30 iterations. The model gets
the guard code `wait_polling`: check once without sleeping and schedule the follow-up with
`plugin_background_job` (`delayMs`), or end the turn and report what it waits for.

Dispatcher workers (`dispatch:`) and subagents (`subagent:`) are exempt; they do not hold the
operator's conversation.
