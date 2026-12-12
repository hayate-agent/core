import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness, NO_REPLY } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

// Live (Raiden, 2026-12-12): the agent default "en" made every host notice of German chats English
// ("⏳ Still working…", "🔄 Switched to a new session…"). The default is a fallback only; the language
// the operator actually writes in decides, an explicit per-conversation setting still wins.
test("host notices follow the operator's language unless the conversation has an explicit setting", async () => {
  let turns = 0, now = 1000;
  const runtime = new FakeRuntime((_text, key) => {
    turns++;
    const event = runtime.sessions.get(key)!.options.at(-1)!.onEvent;
    event?.({ type: "tool", phase: "start", name: "bash", callId: `ci-${turns}` });
    event?.({ type: "tool", phase: "end", name: "bash", callId: `ci-${turns}`, detail: `CI run 722 still running (poll ${turns})` });
    h.planContinuation(key, { state: "waiting", next: "Recheck CI", wait: { reason: "CI-Lauf 722 läuft noch", retryAfterMs: 600_000, deadline: 7_200_000 } });
    return NO_REPLY;
  });
  let policy: { default: string; conversations?: Record<string, string> } = { default: "en" };
  const h = new Harness({ runtime, now: () => now, language: () => policy, tickMs: 60000, completionCheck: async () => ({ state: "continue", next: "Recheck CI" }) });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {};
  try {
    const key = msg("").sessionKey;
    assert.equal(h.conversationLocale(key), "en", "nothing observed yet: agent default");
    await h.submit(msg("Bitte merge den PR, sobald die CI grün ist, und sag mir dann Bescheid.")); await h.drained();
    assert.equal(h.conversationLocale(key), "de");
    assert.ok(channel.sent.some(item => item.text.startsWith("⏳ Läuft weiter, wartet gerade: CI-Lauf 722")), `the waiting notice is German: ${JSON.stringify(channel.sent.map(item => item.text))} ${JSON.stringify(h.state(key).tasks?.map(t => [t.state, t.wait, t.anchor?.language]))}`);
    h.state(key).tasks = []; await h.submit(msg("ok")); await h.drained();
    assert.equal(h.conversationLocale(key), "de", "an unrecognizable short message keeps the observed language");
    const persisted = JSON.parse(JSON.stringify(h.snapshotSessions()));
    const restored = new Harness({ runtime: new FakeRuntime(), language: () => policy });
    restored.restoreSessions(persisted);
    assert.equal(restored.conversationLocale(key), "de", "survives a restart");
    assert.equal(h.conversationLocale(key, "en"), "de", "an older order's language never outranks the current one");
    policy = { default: "en", conversations: { [key]: "es" } };
    assert.equal(h.conversationLocale(key), "es", "an explicit conversation setting wins");
    assert.equal(h.conversationLocale(key, "ru"), "es", "even over a tagged input or anchor");
    h.state(key).tasks = []; await h.submit(msg("Please also check the open orders for this project.")); await h.drained();
    policy = { default: "en" };
    assert.equal(h.conversationLocale(key), "en", "a language switch by the operator is followed");
    await restored.stop(0);
  } finally { await h.stop(0); }
});

test("/stop, /new and /compact answer in the language the operator writes in", async () => {
  const { installCommands } = await import("../src/commands.js");
  const h = new Harness({ runtime: new FakeRuntime(() => "ok"), language: () => ({ default: "en" }) });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {};
  installCommands({ harness: h, admins: ["owner"], approvals: { mode: "off", tools: [] }, agent: "test", skills: () => [], reloadSkills: async () => {}, restart: async () => {} });
  try {
    await h.accept({ ...msg("Bitte prüfe kurz den Stand der offenen Aufträge.", "owner"), id: "de-1" }); await h.drained();
    await h.accept({ ...msg("/stop", "owner"), id: "stop-1" }); await h.drained();
    assert.match(channel.sent.at(-1)!.text, /^⏹️ Gestoppt\. Wiederkehrende Quellen bleiben unverändert/);
    await h.accept({ ...msg("Please check the open orders for this project.", "owner"), id: "en-1" }); await h.drained();
    await h.accept({ ...msg("/stop", "owner"), id: "stop-2" }); await h.drained();
    assert.match(channel.sent.at(-1)!.text, /^⏹️ Stopped\. Recurring sources are unchanged/);
  } finally { await h.stop(0); }
});
