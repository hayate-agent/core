import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
// Detached work and tool-free assessments must retain the origin, not whichever chat is active now.
const origin = new AsyncLocalStorage<string>();
export const withMatrixOrigin = <T>(key: string, work: () => T): T => origin.run(key, work);
export const matrixOrigin = () => origin.getStore();
/** For decision models only: they are not bound to the chat's model mode. */
export const withoutMatrixOrigin = <T>(work: () => T): T => origin.exit(work);
/** /btw and /bg sessions carry their chat in the key, so ancestry also survives a restart. */
const sideSessionParent = (key: string) => /^([\s\S]+):(?:btw|bg:[0-9a-f]{6})$/.exec(key)?.[1];
export type ChatMode = "auto" | "confidential" | "frontier";
const presets = new Map<string, ChatMode>([
  ["hayate-local", "confidential"],
  ["hayate-default", "auto"],
  ["hayate-frontier", "frontier"],
]);
import type { Complexity, ModelRoles, ModelPair } from "./model-roles.js";
import type { CentralCatalog } from "./central-catalog.js";
interface Row {
  id: string;
  ref: string;
  location: "cloud" | "cluster" | "host";
  agent?: string;
  family?: string;
  trusted?: boolean;
  frontier?: boolean;
  simpleOnly?: boolean;
  modes: string[];
  ratings: Record<string, number>;
}
interface Profile {
  id: string;
  name: string;
  scope: string;
  escalation: boolean;
  main?: string;
  fallbacks?: Record<string, string>;
  roles?: Record<string, string>;
  thinking?: Record<string, string>;
  analysis?: string;
  minimum: Record<string, number>;
  weights: Record<string, number>;
}
interface Matrix {
  agent: string;
  enabled: boolean;
  models: Row[];
  profiles: Profile[];
  profile: string;
  catalog?: CentralCatalog;
}
/** Role models persisted with an admitted plan. */
interface StoredRoles {
  matrixProfile?: string;
  planner: string;
  validator: string;
  roleModels?: { simple?: string; medium?: string; high?: string };
}
interface Selection {
  mode: ChatMode;
  profile?: string;
}
function read<T>(path: string, otherwise: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return otherwise;
    throw e;
  }
}
export class ModelMatrix {
  private failures = new Map<string, { until: number; count: number }>();
  constructor(
    private home: string,
    private clock: () => number = Date.now,
    private parent: (key: string) => string | undefined = () => undefined,
  ) {}
  private root(key: string) {
    const seen = new Set<string>();
    while (!seen.has(key) && seen.size < 32) {
      seen.add(key);
      const next = this.parent(key) ?? sideSessionParent(key);
      if (!next) return key;
      key = next;
    }
    throw Error("Invalid matrix session ancestry");
  }
  private file(key: string) {
    return join(this.home, "matrix-chats", createHash("sha256").update(key).digest("hex") + ".json");
  }
  selection(key: string): Selection {
    const saved = read<Selection | undefined>(this.file(this.root(key)), undefined);
    if (saved && !["auto", "confidential", "frontier"].includes(saved.mode)) throw Error("Invalid chat mode");
    if (saved?.profile) return saved;
    const data = this.data();
    // Without a saved selection the default preset also determines the mode.
    const choice: Selection = saved ?? { mode: (data?.enabled ? presets.get(data.profile) : undefined) ?? "auto" };
    // Selections saved before presets carry only a mode; pair them exactly as /mode does now.
    const profile = this.paired(data, choice.mode);
    if (profile) choice.profile = profile;
    return choice;
  }
  /** Preset for a mode without its own profile; auto needs one only when the matrix default is another preset. */
  private paired(data: Matrix | undefined, mode: ChatMode): string | undefined {
    if (!data?.enabled || !presets.has(data.profile)) return;
    if (mode === "auto" && presets.get(data.profile) === "auto") return;
    return data.profiles.find((p) => presets.get(p.id) === mode)?.id;
  }
  private data() {
    return read<Matrix | undefined>(join(this.home, "model-matrix.json"), undefined);
  }
  command(key: string, command: "mode" | "profile", args: string) {
    if (this.root(key) !== key) throw Error("Change the profile or mode in the parent chat");
    const data = this.data(),
      selection = this.selection(key),
      arg = args.trim();
    if (!data?.enabled) throw Error("No assigned matrix");
    if (command === "profile" && arg === "list")
      return data.profiles
        .filter((p) => this.rows(key, p.id).length)
        .map((p) => p.name)
        .join(" · ");
    if (!arg) return `${selection.mode} · ${selection.profile ?? data.profile}`;
    if (command === "mode") {
      if (arg !== "auto" && arg !== "confidential" && arg !== "frontier") throw Error("Use /mode auto|confidential|frontier");
      selection.mode = arg;
      if (presets.has(selection.profile ?? data.profile)) {
        const paired = data.profiles.find((p) => presets.get(p.id) === arg);
        if (!paired) throw Error("Missing profile for this mode");
        selection.profile = paired.id;
      }
    } else if (arg === "reset" || arg === "auto") {
      delete selection.profile;
      const paired = this.paired(data, selection.mode);
      if (paired) selection.profile = paired;
      else if (presets.has(data.profile) && presets.get(data.profile) !== selection.mode) throw Error("Missing profile for this mode");
    } else {
      const name = arg.replace(/^use\s+/, "");
      const p = data.profiles.find((p) => p.id === name || p.name === name);
      if (!p) throw Error("Unknown profile");
      selection.profile = p.id;
      selection.mode = presets.get(p.id) ?? selection.mode;
    }
    if (!this.rows(key, selection.profile ?? data.profile, selection.mode).some((m) => m.modes.includes("text") && !m.simpleOnly))
      throw Error("No compatible model for this profile and mode");
    mkdirSync(join(this.home, "matrix-chats"), { mode: 0o700, recursive: true });
    const dst = this.file(key),
      tmp = dst + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(selection), { mode: 0o600, flag: "wx" });
    renameSync(tmp, dst);
    return `${selection.mode} · ${selection.profile ?? data.profile}`;
  }
  rows(key: string, id?: string, mode?: ChatMode) {
    const data = this.data();
    if (!data?.enabled) return [];
    const selected = this.selection(key);
    mode ??= selected.mode;
    const p = data.profiles.find((p) => p.id === (id ?? selected.profile ?? data.profile));
    if (!p) throw Error("Missing profile");
    return data.models.filter(
      (m) =>
        (mode === "auto" || (mode === "confidential" && m.trusted === true) || (mode === "frontier" && m.frontier === true)) &&
        (p.id !== "hayate-local" || (m.location !== "cloud" && m.trusted === true)) &&
        (p.id !== "hayate-frontier" || (m.frontier === true && (m.family === "gpt" || m.family === "claude"))) &&
        (m.location !== "host" || m.agent === data.agent) &&
        (p.scope !== "host" || m.location === "host") &&
        (m.location !== "cloud" || p.scope === "any" || (p.scope === "prefer-local" && p.escalation)) &&
        Object.entries(p.minimum).every(([k, n]) => (m.ratings[k] ?? 0) >= n),
    );
  }
  /** Central model list; visibility only, selection still follows profile and mode. */
  catalog(): CentralCatalog | undefined {
    const data = this.data();
    return data?.enabled ? data.catalog : undefined;
  }
  preset(key: string) {
    const data = this.data();
    if (!data?.enabled) return;
    const choice = this.selection(key),
      id = choice.profile ?? data.profile;
    if (!presets.has(id)) return;
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile || presets.get(id) !== choice.mode) throw Error("Incompatible matrix profile and mode");
    return profile;
  }
  /** An admitted plan keeps the role source it was created with, whatever preset is active now. */
  executionRoles(key: string, base: ModelRoles | undefined, stored?: StoredRoles): ModelRoles | undefined {
    return stored?.matrixProfile ? this.roleConfig(key, base, stored) : base;
  }
  /** Profile roles and failure cooldowns only steer new choices. With `stored`, keep each admitted
   * model the chat's mode and profile scope still allow: assigning a role to another model must
   * not stop work that is already running. */
  roleConfig(key: string, base: ModelRoles | undefined, stored?: StoredRoles): ModelRoles | undefined {
    const profile = this.preset(key);
    if (!profile || !base?.enabled) return base;
    const rows = this.rows(key);
    const pick = (role: string, effort: string, bound?: string): ModelPair => {
      const eligible = [profile.roles?.[role], profile.fallbacks?.[role]].flatMap((id) => {
        const row = id ? rows.find((m) => m.id === id && m.modes.includes("text") && !m.simpleOnly) : undefined;
        return row ? [row] : [];
      });
      const row = stored
        ? (rows.find((m) => m.ref === bound && m.modes.includes("text") && !m.simpleOnly) ?? eligible[0])
        : eligible.find((m) => (this.failures.get(m.ref)?.until ?? 0) <= this.clock());
      if (!row) throw Error("No eligible model for " + role);
      return { model: row.ref, thinking: profile.thinking?.[effort] ?? "medium" };
    };
    const roles = {
      dispatcher: pick("planning", "dispatcher", stored?.planner),
      simple: pick("speed", "simple", stored?.roleModels?.simple),
      medium: pick("coding", "worker", stored?.roleModels?.medium),
      high: pick("reasoning", "complex", stored?.roleModels?.high),
      reviewer: pick("review", "review"),
      validator: pick("validator", "validator", stored?.validator),
    };
    return { enabled: true, roles };
  }
  /** Policy identity only, never a selection: ignores failure cooldowns and never throws.
   * Actual validator selection still fails closed through roleConfig. */
  policyRoles(key: string | undefined, base: ModelRoles | undefined): ModelRoles | "unavailable" | undefined {
    if (!key) return base;
    try {
      return this.roleConfig(key, base, { planner: "", validator: "" });
    } catch {
      return "unavailable";
    }
  }
  enabled() {
    return this.data()?.enabled === true;
  }
  check(key: string, ref: string) {
    for (const owner of new Set([key, matrixOrigin()])) {
      if (!owner) continue;
      const { mode, profile } = this.selection(owner);
      if (mode === "auto" && !profile && !this.preset(owner)) continue;
      if (!this.rows(owner).some((m) => m.ref === ref)) throw Error(`Model not eligible for ${mode} chat`);
    }
  }
  failed(ref: string, message: string) {
    if (
      !/(?:\b(?:408|429|500|502|503|504)\b|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|overloaded|CudaFailed)/i.test(
        message,
      )
    )
      return false;
    const now = this.clock(),
      prev = this.failures.get(ref);
    if (!prev || prev.until <= now) {
      const count = prev && now - prev.until < 900000 ? Math.min(prev.count + 1, 5) : 1;
      this.failures.set(ref, { count, until: now + Math.min(600000, 60000 * 2 ** (count - 1)) });
    }
    return true;
  }
  mainClassifier(key: string, available: Set<string>) {
    const profile = this.preset(key);
    const data = this.data();
    if (!profile || profile.main || !data) return;
    // A decision model, not a worker: the chat's mode narrows planners, workers and validators only.
    // Trusted homelab models keep the task text local in every mode.
    return data.models.filter(m => m.location !== 'cloud' && (m.location !== 'host' || m.agent === data.agent) && m.trusted && !m.simpleOnly &&
      m.modes.includes('text') && available.has(m.ref) && (this.failures.get(m.ref)?.until ?? 0) <= this.clock())
      .sort((a,b) => (b.ratings.planning ?? 0) - (a.ratings.planning ?? 0) ||
        (b.ratings.speed ?? 0) - (a.ratings.speed ?? 0))[0]?.ref;
  }
  choose(key: string, current: string, available: Set<string>, analysis: boolean, image: boolean, alternative = false, complexity?: Complexity) {
    const data = this.data();
    if (!data?.enabled) return;
    const selection = this.selection(key),
      profile = data.profiles.find((p) => p.id === (selection.profile ?? data.profile));
    if (!profile) throw Error("Missing profile");
    const previous = data.models.find((m) => m.ref === current);
    // Per-task choice applies inside every preset; the preset and mode already limit the eligible rows.
    const routine = !analysis && !profile.main && presets.get(profile.id) === selection.mode && complexity !== 'high';
    const simple = routine && complexity === 'simple';
    const eligible = this.rows(key).filter(
      (m) =>
        available.has(m.ref) &&
        m.modes.includes(image ? "image" : "text") &&
        (this.failures.get(m.ref)?.until ?? 0) <= this.clock() &&
        (!profile.main || profile.main === m.id || profile.fallbacks?.main === m.id) &&
        (!alternative || m.ref !== current) &&
        (!alternative || previous?.location === "cloud" || m.location !== "cloud") &&
        (!(analysis && profile.analysis === "local") || m.location !== "cloud") &&
        (analysis || selection.mode !== "auto" || profile.scope !== "prefer-local" || m.location !== "cloud") &&
        ((simple && (m.ratings.intelligence ?? 0) >= 2 && (m.ratings.reasoning ?? 0) >= 2) ||
          !(m.simpleOnly || (m.location === "cluster" && m.ref.endsWith("/muse-glimmer-1.5-30b")))),
    );
    // Unknown difficulty uses the medium floor, never the simple tier.
    if (routine) {
      const need = simple ? 2 : 4;
      const suitable = eligible.filter(m => (m.ratings.intelligence ?? 0) >= need && (m.ratings.reasoning ?? 0) >= need);
      // Worker bindings are not Main pins. Rank only after the quality floor and local preference.
      const utility = (m: Row) => Object.entries(profile.weights).reduce((s,[key,w]) => s + w * (m.ratings[key] ?? 0), 0);
      const lighter = suitable.sort((a,b) => Number(a.location === 'cloud') - Number(b.location === 'cloud') ||
        utility(b) - utility(a) ||
        (b.ratings.speed ?? 0) - (a.ratings.speed ?? 0) || a.ratings.intelligence! - b.ratings.intelligence!)[0];
      if (lighter) return lighter.ref;
    }
    const score = (m: Row) =>
      Object.entries(analysis || complexity === 'high' ? { intelligence: 1, reasoning: 1, planning: 1 } : { ...profile.weights, intelligence: 5 }).reduce(
        (a, [k, n]) => a + n * (m.ratings[k] ?? 0),
        0,
      );
    return eligible.sort(
      (a, b) =>
        Number(b.id === profile.main) - Number(a.id === profile.main) ||
        score(b) - score(a) ||
        (b.ratings.reasoning ?? 0) - (a.ratings.reasoning ?? 0) ||
        (b.ratings.speed ?? 0) - (a.ratings.speed ?? 0),
    )[0]?.ref;
  }
}
