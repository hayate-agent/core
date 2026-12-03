import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ContextMaintenance, contextPolicy } from "../src/context-maintenance.js";
import type { RuntimeSession } from "../src/types.js";

// The handover notice says what actually happened. A warning appears only when no retrospective
// was generated; a successful handover does not claim the retrospective "may be incomplete".
const cases = [
  ["generated", "de", /Rückschau gespeichert/, /keine Rückschau/],
  ["failed", "de", /keine Rückschau/, /Rückschau gespeichert/],
  ["invalid", "de", /keine Rückschau/, /Rückschau gespeichert/],
  ["unavailable", "de", /keine Rückschau/, /Rückschau gespeichert/],
  ["generated", "en", /retrospective saved/, /No retrospective/],
  ["failed", "en", /No retrospective could be generated/, /retrospective saved/],
] as const;

for (const [scenario, locale, expected, absent] of cases) {
  test(`handover notice reflects summary status: ${scenario} (${locale})`, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "handover-notice-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const summarize = scenario === "unavailable" ? undefined : async () => {
      if (scenario === "failed") throw Error("provider down");
      return scenario === "invalid" ? " " : "Decisions.\nCURRENT STATE AND NEXT STEPS\nContinue the rollout";
    };
    const m = new ContextMaintenance(home, () => contextPolicy(), undefined, Date.now, summarize, () => locale);
    const source = { status: () => ({ sessionId: "old" }), archiveEntries: () => [] } as unknown as RuntimeSession;
    await m.request("mem:room1", { action: "handover", preserve: "state", resume: "continue" });
    const notice = await m.beforeTurn("mem:room1", source, async () => ({ status: () => ({ sessionId: "new" }) }) as RuntimeSession);
    assert.equal((await m.status("mem:room1")).handover?.summaryStatus, scenario);
    assert.match(notice!, expected);
    assert.doesNotMatch(notice!, absent);
    assert.doesNotMatch(notice!, /may be incomplete|kann unvollständig/);
  });
}
