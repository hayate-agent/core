import assert from "node:assert/strict";
import { test } from "node:test";
import { shellSleepSeconds, guardShellWait } from "../src/shell-wait.js";
import { toolGuardDenialReason } from "../src/tool-guard-error.js";

test("estimates literal sleeps and loop multipliers", () => {
  assert.equal(shellSleepSeconds("ls -la"), 0);
  assert.equal(shellSleepSeconds("sleep 5; echo done"), 5);
  assert.equal(shellSleepSeconds("sleep 2m"), 120);
  assert.equal(shellSleepSeconds("for i in 1 2 3 4; do sleep 100; gh run view; done"), 400);
  assert.equal(shellSleepSeconds("for i in $(seq 1 16); do sleep 45; ssh host check; done"), 720);
  assert.equal(shellSleepSeconds("for i in {1..10}; do sleep 30; done"), 300);
  assert.equal(shellSleepSeconds("until curl -sf x; do sleep 10; done"), 300);
  assert.equal(shellSleepSeconds("for i in 1 2; do for j in 1 2 3; do sleep 1; done; done"), 6);
  assert.equal(shellSleepSeconds("for i in 1 2 3; do echo $i; done; sleep 4"), 4, "a sleep after a closed loop is not multiplied");
  assert.equal(shellSleepSeconds("echo nosleep 500"), 0);
});

test("guard blocks long conversation waits with an actionable reason, exempts workers", () => {
  const long = { command: "for i in 1 2 3 4 5; do sleep 80; gh pr checks; done" };
  assert.throws(() => guardShellWait("plugin:workspaces:x", "bash", long, 60), error => {
    assert.match(toolGuardDenialReason(error), /^wait_polling: .*plugin_background_job/);
    return true;
  });
  assert.doesNotThrow(() => guardShellWait("plugin:workspaces:x", "bash", { command: "sleep 30; gh pr checks" }, 60));
  assert.doesNotThrow(() => guardShellWait("dispatch:abc:tok", "bash", long, 60));
  assert.doesNotThrow(() => guardShellWait("subagent:x", "bash", long, 60));
  assert.doesNotThrow(() => guardShellWait("plugin:workspaces:x", "read", long, 60));
  assert.doesNotThrow(() => guardShellWait("plugin:workspaces:x", "bash", long, 0), "0 disables");
});
