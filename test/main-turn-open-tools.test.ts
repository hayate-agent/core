import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg, type FakeSession } from "./fakes.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  assert.ok(predicate(), "fixture deadline reached");
}

test("main silence never aborts unresolved concurrent tools; final completion rearms escalation", async () => {
  const h = new Harness({ runtime: new FakeRuntime(() => "done"), tickMs: 60000, busyMode: "queue",
    mainTurnInactivityMs: 20, mainTurnStallAbortMs: 40, log: () => {} });
  const channel = new MemoryChannel(); h.addChannel(channel);
  const session = await h.sessionFor("mem:room1") as FakeSession;
  const release = session.hold();
  try {
    await h.submit({ ...msg("work"), id: "long-tools" });
    await until(() => session.prompts.length === 1);
    const emit = session.options[0]!.onEvent!;
    emit({ type: "tool", phase: "start", name: "bash", callId: "deploy" });
    emit({ type: "tool", phase: "start", name: "write" });
    await until(() => channel.texts().some(text => text.includes("Suspected inactivity")));
    await sleep(100);
    assert.equal(session.aborted, 0, "silent tool is not proof of a stalled model");
    emit({ type: "tool", phase: "end", name: "bash", callId: "deploy" });
    emit({ type: "tool", phase: "end", name: "write", callId: "other" });
    // Missing-ID starts can pair by name; start a second known owner to prove
    // unrelated ends cannot accidentally remove it.
    emit({ type: "tool", phase: "start", name: "bash", callId: "migration" });
    emit({ type: "tool", phase: "end", name: "bash", callId: "unrelated" });
    await sleep(100);
    assert.equal(session.aborted, 0);
    emit({ type: "tool", phase: "end", name: "bash", callId: "migration" });
    await until(() => session.aborted > 0);
    assert.equal(session.prompts.length, 1, "no replay");
  } finally { release(); await h.stop(1000); }
});
