import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OperatorModelPreferences } from "../src/operator-model-selection.js";

test("operator selection is serialized, durable and validated before publication", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "operator-model-"));
  try {
    const file = path.join(home, "choice.json"), preferences = new OperatorModelPreferences(file);
    await preferences.load(); assert.deepEqual(preferences.get(), {});
    await Promise.all([preferences.set({ model: "anthropic/opus" }), preferences.set({ thinking: "high" })]);
    const restored = new OperatorModelPreferences(file); await restored.load();
    assert.equal(restored.get().model, "anthropic/opus");
    assert.equal(restored.get().thinking, "high");
    assert.equal(typeof restored.get().revision, "string");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(preferences.set({ model: "invalid" }));
    assert.equal(preferences.get().model, "anthropic/opus");
    await preferences.set({ thinking: "low" }); assert.equal(preferences.get().thinking, "low");
    await writeFile(file, '{"unexpected":true}');
    await assert.rejects(new OperatorModelPreferences(file).load());
  } finally { await rm(home, { recursive: true, force: true }); }
});
