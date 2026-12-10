import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { GatewayProgress } from "../src/channels/progress.js";
import type { TurnEvent } from "../src/types.js";

const queue: TurnEvent = { type: "model_queue", state: "waiting" };
const compact: TurnEvent = { type: "compaction", state: "started", reason: "threshold" };
async function collect(events: TurnEvent[], mode: "off" | "reduced" | "full" = "reduced") {
  const sent: string[] = [];
  const p = new GatewayProgress(mode, async text => { sent.push(text); });
  for (const event of events) { p.event(event); await setImmediate(); }
  await p.finish();
  return sent;
}
for (const [name, events] of [
  ["queue", Array<TurnEvent>(60).fill(queue)],
  ["compaction", Array<TurnEvent>(60).fill(compact)],
  ["mixed", Array.from({ length: 60 }, (_, i) => i % 2 ? queue : compact)],
] as const) {
  test(`${name} lifecycle notices stop at shared 50-event budget`, async () => {
    const first = await collect(events.slice(0, 50));
    const all = await collect([...events]);
    assert.equal(first.length, 50);
    assert.deepEqual(all, first);
  });
}
test("short queue lifecycle retains ordered text", async () => {
  assert.deepEqual(await collect([queue, { type: "model_queue", state: "admitted" }, { type: "model_queue", state: "cancelled" }]), [
    "⏳ Wartet auf lokale Modellkapazität; noch keine eigene Modellaktivität.",
    "Lokale Modellanfrage zugelassen; Anbieterfortschritt noch unbekannt.",
    "Warten auf lokale Modellkapazität abgebrochen.",
  ]);
});
test("off mode emits no lifecycle notices", async () => {
  assert.deepEqual(await collect(Array<TurnEvent>(60).fill(queue), "off"), []);
});
test("full mode also bounds lifecycle notices", async () => {
  assert.equal((await collect(Array<TurnEvent>(60).fill(compact), "full")).length, 50);
});
test("tool notices consume the same lifecycle budget", async () => {
  const tool: TurnEvent = { type: "tool", phase: "end", name: "bash" };
  const sent = await collect([...Array<TurnEvent>(49).fill(tool), queue, compact]);
  assert.equal(sent.join("\n").includes("Kontext wird komprimiert"), false);
  assert.equal(sent.join("\n").includes("Wartet auf lokale Modellkapazität"), true);
});
