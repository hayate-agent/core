import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
// Detached work and tool-free assessments must retain the origin, not whichever chat is active now.
const origin = new AsyncLocalStorage<string>();
export const withMatrixOrigin = <T>(key: string, work: () => T): T => origin.run(key, work);
export const matrixOrigin = () => origin.getStore();
/** /btw and /bg sessions carry their chat in the key, so ancestry also survives a restart. */
const sideSessionParent = (key: string) => /^([\s\S]+):(?:btw|bg:[0-9a-f]{6})$/.exec(key)?.[1];
export type ChatMode = "auto" | "confidential" | "frontier";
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
  fallbacks?: { main?: string };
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
    const choice = read<Selection>(this.file(this.root(key)), { mode: "auto" });
    if (!["auto", "confidential", "frontier"].includes(choice.mode)) throw Error("Invalid chat mode");
    return choice;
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
    } else if (arg === "reset" || arg === "auto") delete selection.profile;
    else {
      const name = arg.replace(/^use\s+/, "");
      const p = data.profiles.find((p) => p.id === name || p.name === name);
      if (!p) throw Error("Unknown profile");
      selection.profile = p.id;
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
        (m.location !== "host" || m.agent === data.agent) &&
        (p.scope !== "host" || m.location === "host") &&
        (m.location !== "cloud" || p.scope === "any" || (p.scope === "prefer-local" && p.escalation)) &&
        Object.entries(p.minimum).every(([k, n]) => (m.ratings[k] ?? 0) >= n),
    );
  }
  enabled() {
    return this.data()?.enabled === true;
  }
  check(key: string, ref: string) {
    for (const owner of new Set([key, matrixOrigin()])) {
      if (!owner) continue;
      const { mode, profile } = this.selection(owner);
      if (mode === "auto" && !profile) continue;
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
  choose(key: string, current: string, available: Set<string>, analysis: boolean, image: boolean, alternative = false) {
    const data = this.data();
    if (!data?.enabled) return;
    const selection = this.selection(key),
      profile = data.profiles.find((p) => p.id === (selection.profile ?? data.profile));
    if (!profile) throw Error("Missing profile");
    const previous = data.models.find((m) => m.ref === current);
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
        !(m.simpleOnly || (m.location === "cluster" && m.ref.endsWith("/muse-glimmer-1.5-30b"))),
    );
    const score = (m: Row) =>
      Object.entries(analysis ? { intelligence: 1, reasoning: 1, planning: 1 } : { ...profile.weights, intelligence: 5 }).reduce(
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
