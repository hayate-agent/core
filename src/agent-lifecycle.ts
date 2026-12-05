import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileDurable } from "./durable.js";
import type { PluginModule } from "./plugins.js";

export interface AgentLifecycleSnapshot {
  core: { version: string; revision?: string };
  startedAt: number;
  previous?: { version: string; revision?: string; startedAt: number };
  state: "starting" | "running" | "restarting" | "stopping";
  update?: { phase: string; updatedAt: number };
}
const phases = new Set(["checking", "available", "preparing", "prepared", "activated", "failed", "disabled", "external-owner", "idle"]);
/** Host facts, not Matrix messages, desired releases, paths or model-generated text. */
export class AgentLifecycle {
  private value: AgentLifecycleSnapshot;
  constructor(private readonly home: string, core: AgentLifecycleSnapshot["core"], startedAt = Date.now(), private readonly warn: (message: string) => void = () => {}) {
    this.value = { core: { ...core }, startedAt, state: "starting" };
  }
  async open(): Promise<void> {
    const file = path.join(this.home, "agent-runtime.json");
    try {
      const previous = JSON.parse(await readFile(file, "utf8"));
      if (typeof previous.version === "string" && typeof previous.startedAt === "number") this.value.previous = {
        version: previous.version, ...(typeof previous.revision === "string" ? { revision: previous.revision } : {}), startedAt: previous.startedAt,
      };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.warn("Agent runtime history unavailable; previous process metadata omitted"); }
    try { await writeFileDurable(file, JSON.stringify({ ...this.value.core, startedAt: this.value.startedAt }) + "\n"); }
    catch { this.warn("Agent runtime history could not be saved; restart comparison unavailable on next start"); }
  }
  state(state: AgentLifecycleSnapshot["state"]): void { this.value.state = state; }
  snapshot(): AgentLifecycleSnapshot { return structuredClone(this.value); }
  async refreshUpdate(): Promise<void> {
    try {
      const update = JSON.parse(await readFile(path.join(this.home, "software-updates/status.json"), "utf8"));
      this.value.update = phases.has(update?.phase) && Number.isFinite(update.updatedAt) ? { phase: update.phase, updatedAt: update.updatedAt } : undefined;
    } catch { this.value.update = undefined; /* Unavailable journal is not a current update fact. */ }
  }
  plugin(): PluginModule {
    return { apiVersion: 1, updateAdmission: "foreground-owned", activate: api => {
      api.registerService("agent-lifecycle", 1, { snapshot: () => this.snapshot() });
    } };
  }
}
