import test from "node:test";
import assert from "node:assert/strict";
import { MemoryProviderLifecycle } from "../src/memory-provider-lifecycle.js";
import type { MemoryProvider } from "../src/memory.js";

for (const operation of ["revise", "forget"] as const) {
  for (const mode of ["own", "owner", "unchanged"] as const) {
    test(`${operation} retains submitted context during ${mode} target lookup`, async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const calls: string[] = [];
      const provider: MemoryProvider = {
        capabilities: { semantic: false, revisions: true },
        async status() { return {} as any; }, async put() { return {} as any; },
        async get() { entered(); await gate; return mode === "owner" ? undefined : {} as any; },
        async search() { return []; },
        async revise(context) { calls.push(context.sessionKey); return {} as any; },
        async forget(context) { calls.push(context.sessionKey); },
        async reindex() {}, async close() {},
      };
      const lifecycle = new MemoryProviderLifecycle(async () => provider, key => key === "worker-a" ? "owner-a" : key);
      await lifecycle.ensureConnected();
      try {
        const context = { sessionKey: "worker-a" };
        const pending = operation === "revise"
          ? lifecycle.revise(context, "record", "revision", { text: "updated" })
          : lifecycle.forget(context, "record", "revision");
        await ready;
        if (mode !== "unchanged") context.sessionKey = "foreign-b";
        release(); await pending;
        assert.deepEqual(calls, [mode === "owner" ? "owner-a" : "worker-a"]);
        assert.equal(context.sessionKey, mode === "unchanged" ? "worker-a" : "foreign-b");
      } finally { release(); await lifecycle.close(); }
    });
  }
}
