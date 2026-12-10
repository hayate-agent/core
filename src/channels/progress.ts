import type { TurnEvent } from "../types.js";
import { resourceUsageLabel } from "../resource-usage-label.js";
import { message } from "../language.js";

// PI exposes resource helpers without the server-tool namespace prefix.
const mcpResourceTools = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

// Keep telemetry budgets in UTF-16 units without splitting valid surrogate pairs.
function progressPrefix(text: string, limit: number): string {
  let end = limit;
  if (text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF &&
      text.charCodeAt(end) >= 0xDC00 && text.charCodeAt(end) <= 0xDFFF) end--;
  return text.slice(0, end);
}

export type ProgressMode = "off" | "reduced" | "full";
export function progressMode(value = "off"): ProgressMode {
  if (value === "off" || value === "reduced" || value === "full") return value;
  throw new Error("Progress mode must be off, reduced or full");
}

/** Ephemeral, bounded telemetry; never blocks the durable reply pipeline. */
export class GatewayProgress {
  private pending: string[] = [];
  private scheduled?: NodeJS.Timeout;
  private sending: Promise<void> = Promise.resolve();
  private queuedText?: string;
  private draining = false;
  private count = 0;
  private active = new Map<string, { since: number; count: number; error: boolean }>();
  private heartbeat?: NodeJS.Timeout;
  private closed = false;
  constructor(private mode: ProgressMode, private send: (text: string) => Promise<void>, private heartbeatMs = 15000) {
    if (mode !== "off") {
      this.heartbeat = setInterval(() => {
        if (this.closed || !this.active.size || this.count >= 50) return;
        this.count++;
        const now = Date.now();
        this.pending.push([...this.active].map(([name, state]) => `⏳ ${name} läuft weiterhin (${Math.floor((now - state.since) / 1000)} s); noch kein Ergebnis.`).join("\n"));
        this.flush();
      }, heartbeatMs);
      this.heartbeat.unref?.();
    }
  }
  event(event: TurnEvent): void {
    if (this.closed || this.mode === "off") return;
    if (event.type === "model_queue") {
      this.pending.push(event.state === "waiting" ? "⏳ Wartet auf lokale Modellkapazität; noch keine eigene Modellaktivität."
        : event.state === "admitted" ? "Lokale Modellanfrage zugelassen; Anbieterfortschritt noch unbekannt." : "Warten auf lokale Modellkapazität abgebrochen.");
      this.flush();
      return;
    }
    if (event.type === "resource_usage") {
      if (this.count >= 50) return;
      this.count++;
      this.pending.push(`✓ ${resourceUsageLabel(event)}`);
      if (!this.scheduled) this.scheduled = setTimeout(() => { this.scheduled = undefined; this.flush(); }, 1500);
      return;
    }
    if (event.type === "compaction") {
      this.pending.push(event.state === "started" ? "⏳ Kontext wird komprimiert."
        : event.state === "completed" ? "✓ Kontextkomprimierung abgeschlossen."
          : `⚠ Kontextkomprimierung ${event.state === "cancelled" ? "abgebrochen" : "fehlgeschlagen"}; Originalkontext bleibt erhalten.`);
      this.flush();
      return;
    }
    if (event.type !== "tool") return;
    let error = event.error;
    if (event.phase === "start") {
      const active = this.active.get(event.name);
      if (active) { active.count++; this.count++; return; }
      if (this.active.size < 50) this.active.set(event.name, { since: Date.now(), count: 1, error: false });
    } else {
      const active = this.active.get(event.name);
      if (active) {
        active.error ||= !!event.error;
        if (--active.count > 0) return;
        error ||= active.error;
      }
      this.active.delete(event.name);
    }
    if (this.count >= 50) return;
    const label = event.name.startsWith("mcp__") || mcpResourceTools.has(event.name) ? `MCP · ${event.name}`
      : event.name === "plugin_memory" ? `Memory · ${event.name}`
      : event.name.startsWith("plugin_skill_") ? `Skill · ${event.name}` : event.name;
    if (this.mode === "reduced") {
      const state = event.phase === "start" ? "usage.tool.started" : error ? "usage.tool.failed" : "usage.tool.completed";
      this.pending.push(`${event.phase === "start" ? "⏳" : error ? "⚠" : "✓"} ${label} ${message(event.locale ?? "en", state)}`);
    } else {
      this.pending.push(`${event.phase === "start" ? "⏳" : error ? "⚠" : "✓"} ${label}${!event.name.startsWith("mcp__") && !mcpResourceTools.has(event.name) && event.detail ? `\n${progressPrefix(event.detail, 2000)}` : ""}`);
    }
    this.count++;
    if (!this.scheduled) this.scheduled = setTimeout(() => { this.scheduled = undefined; this.flush(); }, 1500);
  }
  private flush(): void {
    if (!this.pending.length) return;
    // Progress is ephemeral: keep only the newest batch behind a slow sender.
    this.queuedText = progressPrefix(this.pending.splice(0).join("\n\n"), 8000);
    if (this.draining) return;
    this.draining = true;
    this.sending = this.drain();
  }
  private async drain(): Promise<void> {
    try {
      while (this.queuedText !== undefined) {
        const text = this.queuedText;
        this.queuedText = undefined;
        try { await this.send(text); } catch { /* Best-effort telemetry. */ }
      }
    } finally {
      this.draining = false;
    }
  }
  async finish(): Promise<void> {
    this.closed = true;
    clearInterval(this.heartbeat);
    this.active.clear();
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.flush();
    await this.sending;
  }
}
