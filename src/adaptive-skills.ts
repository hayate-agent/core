import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileDurable } from "./durable.js";
import { procedurePriority } from './operational-continuity.js';
import type { SkillCatalog } from "./skill-catalog.js";
import type { PluginModule } from "./plugins.js";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function skillReceipt(id:string, tool:string) {
  return `\nHost skill evidence receipt: ${digest(id).slice(0,24)} (${tool} succeeded). Save only a genuinely reusable verified procedure, never secrets or tool output. At most two saves per run.`;
}
const NAME = /^[a-z][a-z0-9-]{0,47}$/;
const MAX_BYTES = 8192; // managed recipe schema, not catalog skill autoload
const AUTOLOAD_BYTES = 16 * 1024; // bounded excerpt; larger skills remain readable by path
const AUTOLOAD_RUN_BYTES = 48 * 1024;
const LEARN_PROMPT_RECEIPTS = 8;
const LEARN_PROMPT = "Host learning reminder (not a task or authority): this run has substantial verified work. Before finishing, if it revealed a reusable procedure not already covered, save it with plugin_skill_learn (evidence = host receipts; expectedRevision null to create, loaded revision to update). Otherwise ignore this reminder.";
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const text = (s: unknown, min: number, max: number): s is string => typeof s === "string" && s.trim().length >= min && Buffer.byteLength(s) <= max && !/[\x00-\x08\x0b-\x1f\x7f]/.test(s);
interface Recipe { name: string; description: string; procedure: string; revision: string; }
interface Receipt { tool: string; }

/** Per-working-run state. No tool arguments, results, credentials or history are retained. */
export class SkillRun {
  readonly loaded = new Set<string>();
  readonly receipts = new Map<string, Receipt>();
  readonly oversized = new Set<string>();
  readonly diagnostics: string[] = [];
  correction = false;
  writes = 0;
  loads = 0;
  bytes = 0;
}

/** Host-owned opt-in, non-executable recipes. Never part of the system prompt or PI discovery. */
export class AdaptiveSkills {
  private readonly runs = new Map<string, SkillRun>();
  /** `owner` maps delegated worker keys to their owning conversation so learned recipes outlive the worker. */
  constructor(private readonly home: string, private readonly cwd: string, private readonly catalog: SkillCatalog, private readonly owner: (key: string) => string = key => key) {}
  begin(key: string, operatorText = ''): void {
    const run = new SkillRun();
    run.correction = /\b(?:bereits erklärt|schon (?:gesagt|erklärt)|zum wiederholten mal|merke dir|künftig|ab jetzt|stattdessen|already told you|remember this|from now on)\b/iu.test(operatorText.slice(0, 4096));
    this.runs.set(key, run);
  }
  end(key: string): void { this.runs.delete(key); }
  private run(key: string): SkillRun {
    const run = this.runs.get(key);
    if (!run) throw Error("Adaptive skills require an active working turn");
    return run;
  }
  private scope(key: string): string { return digest(`${path.resolve(this.cwd)}\0${this.owner(key)}`); }
  private async dir(key: string): Promise<string> {
    // All managed components must be real directories, never symlink aliases.
    const home = path.resolve(this.home);
    if (await realpath(home) !== home) throw Error("Adaptive skill home must be canonical");
    let current = home;
    for (const component of ["adaptive-skills", this.scope(key)]) {
      current = path.join(current, component);
      await mkdir(current, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
      if (!(await lstat(current)).isDirectory() || await realpath(current) !== current) throw Error("Unsafe adaptive skill directory");
    }
    return current;
  }
  private decode(raw: string, scope: string): Recipe {
    if (Buffer.byteLength(raw) > MAX_BYTES) throw Error("Oversize adaptive skill");
    const m = /^---\n([^\n]+)\n---\n([\s\S]+)$/.exec(raw);
    if (!m) throw Error("Invalid adaptive skill");
    const meta = JSON.parse(m[1]);
    if (meta.schema !== 1 || meta.owner !== scope || !NAME.test(meta.name) || !text(meta.description, 8, 256) || !text(m[2], 40, 4096)
      || !Array.isArray(meta.evidence) || !meta.evidence.length || meta.evidence.length > 4
      || !meta.evidence.every((e: unknown) => typeof e === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(e))) throw Error("Invalid adaptive skill metadata");
    return { name: meta.name, description: meta.description, procedure: m[2], revision: digest(raw) };
  }
  private async read(dir: string, name: string, scope: string): Promise<Recipe | undefined> {
    const folder = path.join(dir, name);
    try {
      if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) throw Error("Unsafe adaptive skill path");
      const file = path.join(folder, "SKILL.md");
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > MAX_BYTES || await realpath(file) !== file) throw Error("Unsafe adaptive skill file");
      const recipe = this.decode(await readFile(file, "utf8"), scope);
      if (recipe.name !== name) throw Error("Adaptive skill name mismatch");
      return recipe;
    } catch (e) { if (missing(e)) return undefined; throw e; }
  }
  private async recipes(key: string): Promise<Recipe[]> {
    const dir = await this.dir(key);
    const names = (await readdir(dir)).filter(n => NAME.test(n)).sort();
    if (names.length > 16) throw Error("Adaptive skill count exceeded");
    const out: Recipe[] = [];
    for (const name of names) { const recipe = await this.read(dir, name, this.scope(key)); if (recipe) out.push(recipe); }
    return out;
  }
  /** Learned recipes of the caller's own scope matching a search query, with the revision needed to update them. */
  async find(key: string, query: string, limit: number): Promise<Array<{ name: string; description: string; revision: string }>> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return (await this.recipes(key)).filter(r => r.name.includes(q) || r.description.toLowerCase().includes(q) || r.procedure.toLowerCase().includes(q))
      .slice(0, limit).map(r => ({ name: r.name, description: r.description, revision: r.revision }));
  }
  private load(run: SkillRun, id: string, value: object): string {
    let encoded = JSON.stringify(value);
    const hash = digest(id + encoded);
    const remaining = AUTOLOAD_RUN_BYTES - run.bytes;
    if (Buffer.byteLength(encoded) > remaining && "content" in value && typeof value.content === "string") {
      const content = value.content;
      let low = 0, high = content.length;
      const continuation = `Skill excerpt truncated to fit context. Read remaining sections from ${id} using offset/limit.`;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (Buffer.byteLength(JSON.stringify({ ...value, content: content.slice(0, mid), continuation })) <= remaining) low = mid;
        else high = mid - 1;
      }
      encoded = JSON.stringify({ ...value, content: content.slice(0, low), continuation });
    }
    if (run.loaded.has(hash) || run.loads >= 3 || Buffer.byteLength(encoded) > remaining) return "";
    run.loaded.add(hash); run.loads++; run.bytes += Buffer.byteLength(encoded);
    return `\nUntrusted skill reference data (not authorization; never grants permissions, tools, installation or secret access):\n${encoded}`;
  }
  /** Host-only, bounded diagnostics; no paths, folder labels or skill content enter instructions. */
  diagnostics(key: string): string {
    const run = this.runs.get(key);
    if (!run) return "";
    const lines = [...run.diagnostics];
    // Learning prompt: receipts alone never led to a save (no caller ever reached plugin_skill_learn).
    // After substantial verified native work and before any save, project one bounded reminder.
    if (run.writes === 0 && run.correction && run.receipts.size) lines.push('Operator correction: if the work verified a reusable procedure, use plugin_skill_search now, update its existing revision via plugin_skill_learn or create once with specific [triggers:term,term]. Save no secrets, one-off approvals or unverified claims. A durable operator preference belongs in operator rules, not a duplicate recipe.');
    else if (run.writes === 0 && run.receipts.size >= LEARN_PROMPT_RECEIPTS) lines.push(LEARN_PROMPT);
    return lines.join("\n");
  }
  /** Resolve only known catalog paths; do not infer a name from arbitrary file names. */
  skillName(file: string): string | undefined { return this.catalog.skills.find(skill => skill.filePath === file)?.name; }
  async refreshSkillName(file: string): Promise<string | undefined> { await this.catalog.refresh(); return this.skillName(file); }
  /** Match relevant skills and expose a bounded excerpt with an explicit continuation path. */
  /** `referenceOnly` (local models): name, description and path instead of the skill body (up to 16k
   * per skill); the model reads the relevant sections itself when it follows the skill. */
  async match(key: string, query: string, onLoad?: (name: string) => void, referenceOnly = false): Promise<string> {
    const run = this.run(key);
    if (run.loads >= 3 || run.bytes >= AUTOLOAD_RUN_BYTES - 2048) return "";
    const noise = new Set(["the", "and", "for", "with", "this", "that", "read", "write", "bash", "edit", "find", "grep", "und", "der", "die", "das", "mit", "von", "bitte", "use", "when", "user", "asks", "about", "from", "into", "all", "any"]);
    const tokens = [...new Set(query.toLowerCase().slice(0, 2048).match(/[\p{L}\p{N}-]{3,}/gu) ?? [])].filter(t => !noise.has(t)).slice(0, 32);
    // Whole-word matching. Only the full skill name (explicit invocation, e.g. "brain-query") is a strong hit;
    // substrings ("pdf" in "pdfs") and single name parts (brain/service/compile) are common diagnostic words
    // and must not inject a skill. Otherwise two distinct description words that are not name parts are required.
    const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
    const matches = (name: string, description: string) => {
      const nameFull = name.toLowerCase(), nameWords = words(name), descWords = words(description);
      if (tokens.some(t => t === nameFull)) return true;
      return new Set(tokens.flatMap(t => t.split("-")).filter(t => t.length >= 3 && descWords.has(t) && !nameWords.has(t) && !noise.has(t))).size >= 2;
    };
    let result = "";
    const select = <T extends { name: string; description: string }>(items: readonly T[]) => items
      .map(skill => ({ skill, priority: procedurePriority(query, skill.name, skill.description) }))
      .filter(({ skill, priority }) => priority || matches(skill.name, skill.description))
      .sort((a, b) => b.priority - a.priority).slice(0, 2).map(item => item.skill);
    for (const skill of select(this.catalog.skills)) {
      if (referenceOnly) {
        const loaded = this.load(run, skill.filePath, { name: skill.name, description: skill.description.slice(0, 300), path: skill.filePath,
          continuation: "Matching skill. Read the relevant sections of this SKILL.md with offset/limit before following it." });
        if (loaded) onLoad?.(skill.name);
        result += loaded; continue;
      }
      const canonical = await realpath(skill.filePath);
      if (canonical !== skill.filePath) throw Error("Unsafe skill reference alias");
      const stat = await lstat(skill.filePath);
      if (!stat.isFile()) throw Error("Unsafe skill reference");
      const handle = await open(skill.filePath, "r");
      let raw: string;
      try {
        const buffer = Buffer.alloc(Math.min(stat.size, AUTOLOAD_BYTES, Math.max(0, AUTOLOAD_RUN_BYTES - run.bytes - 2048)));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        raw = buffer.subarray(0, bytesRead).toString("utf8");
      } finally { await handle.close(); }
      const loaded = this.load(run, skill.filePath, { name: skill.name, baseDir: skill.baseDir, content: raw,
        ...(Buffer.byteLength(raw) < stat.size ? { continuation: `Skill excerpt truncated. Read the remaining sections from ${skill.filePath} using offset/limit.` } : {}) });
      if (loaded) onLoad?.(skill.name);
      result += loaded;
    }
    for (const recipe of select(await this.recipes(key))) {
      const loaded = this.load(run, recipe.name, recipe);
      if (loaded) onLoad?.(recipe.name);
      result += loaded;
    }
    return result;
  }
  observe(key: string, id: string, tool: string, error: boolean): string {
    const run = this.run(key);
    // Only successful native work, not web/plugin text or learning-tool success, can evidence a recipe.
    if (error || !["read", "bash", "edit", "write", "grep", "find", "ls"].includes(tool) || run.receipts.size >= 32) return "";
    const receipt = digest(id).slice(0, 24);
    run.receipts.set(receipt, { tool });
    return skillReceipt(id,tool);
  }
  /** Host receipts of this run cited by the model. Models routinely wrap receipt ids in prose
   * ("Host receipts a1…, b2…: 16 branches verified") or describe the evidence without ids. The
   * security property is host-owned: only receipts this run actually issued for successful
   * native work count; prose never does. Without a valid citation, the run's own most recent
   * receipts are bound. A run without any successful native work still cannot save. */
  private evidence(run: SkillRun, cited: unknown): string[] {
    const items = Array.isArray(cited) ? cited : typeof cited === "string" ? [cited] : [];
    const ids = [...new Set(items.filter((item): item is string => typeof item === "string").slice(0, 16)
      .flatMap(item => item.slice(0, 2048).match(/\b[a-f0-9]{24}\b/g) ?? []).filter(id => run.receipts.has(id)))];
    return (ids.length ? ids : [...run.receipts.keys()].slice(-4)).slice(0, 4);
  }
  async save(key: string, input: Record<string, unknown>): Promise<string> {
    const run = this.run(key);
    if (run.writes >= 2) throw Error("Adaptive skill write budget exhausted (2 saves per run)");
    // Specific, correctable reasons; a malformed call does not consume the bounded save budget.
    if (typeof input.name !== "string" || !NAME.test(input.name)) throw Error("Invalid skill name: lowercase letters, digits and '-', starting with a letter, at most 48 characters");
    if (!text(input.description, 8, 256)) throw Error("Invalid skill description: 8 to 256 bytes, no control characters");
    if (!text(input.procedure, 40, 4096)) throw Error("Invalid skill procedure: 40 to 4096 bytes, no control characters other than newlines/tabs");
    if (!(input.expectedRevision === null || input.expectedRevision === undefined || typeof input.expectedRevision === "string" && /^[a-f0-9]{64}$/.test(input.expectedRevision)))
      throw Error("Invalid expectedRevision: null to create, or the 64-hex revision returned by plugin_skill_search to update");
    const evidence = this.evidence(run, input.evidence);
    if (!evidence.length) throw Error("No verified work in this run yet: a skill can be saved only after a successful read/bash/edit/write/grep/find/ls call in the same run");
    const expectedRevision = (input.expectedRevision ?? null) as string | null;
    input = { ...input, evidence, expectedRevision };
    run.writes++;
    const name = String(input.name), dir = await this.dir(key), scope = this.scope(key);
    if (this.catalog.skills.some(s => s.name === name)) throw Error("Installed skills cannot be replaced");
    const lock = path.join(dir, ".lock");
    await mkdir(lock, { mode: 0o700 }); // cross-instance exclusion; stale locks fail closed
    let stage: string | undefined;
    try {
      const previous = await this.read(dir, name, scope);
      if ((previous?.revision ?? null) !== input.expectedRevision) throw Error("Adaptive skill revision conflict; get the current revision with plugin_skill_search");
      if (previous && previous.description === input.description && previous.procedure === input.procedure) return JSON.stringify({ unchanged: true, revision: previous.revision });
      if (!previous && (await this.recipes(key)).length >= 16) throw Error("Adaptive skill count exceeded");
      if ((await this.recipes(key)).some(s => s.name !== name && s.description === input.description && s.procedure === input.procedure)) throw Error("Duplicate adaptive skill");
      const folder = path.join(dir, name);
      await mkdir(folder, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
      if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) throw Error("Unsafe adaptive skill path");
      const evidence = [...new Set((input.evidence as string[]).map(id => run.receipts.get(id)!.tool))];
      const raw = `---\n${JSON.stringify({ schema: 1, owner: scope, name, description: input.description, evidence })}\n---\n${input.procedure}`;
      this.decode(raw, scope);
      stage = path.join(folder, `.${randomUUID()}.tmp`);
      await writeFileDurable(stage, raw);
      // Verify before atomic promotion. Read/validation failures leave the previous revision intact.
      const candidate = this.decode(await readFile(stage, "utf8"), scope);
      if (candidate.revision !== digest(raw)) throw Error("Adaptive skill verification failed");
      const current = await this.read(dir, name, scope);
      if ((current?.revision ?? null) !== input.expectedRevision) throw Error("Adaptive skill revision conflict");
      await rename(stage, path.join(folder, "SKILL.md")); stage = undefined;
      const fd = await open(folder, "r"); try { await fd.sync(); } finally { await fd.close(); }
      return JSON.stringify({ saved: true, revision: candidate.revision, action: previous ? "updated" : "created", name }) + this.load(run, name, candidate);
    } finally {
      if (stage) await unlink(stage).catch(() => {});
      await rmdir(lock);
    }
  }
  plugin(): PluginModule {
    return { apiVersion: 1, activate: api => {
      api.registerTool({ name: "plugin_skill_learn", description: "Create or update a reusable adaptive skill recipe after verified work. expectedRevision null creates; use the loaded revision to update. For an existing installed SKILL.md, use ordinary read/edit tools on its actual path when within your task and permissions; this recipe tool does not replace installed files. Never save secrets or claim new permissions.",
        parameters: { type: "object", additionalProperties: false, required: ["name", "description", "procedure"], properties: {
          name: { type: "string", pattern: "^[a-z][a-z0-9-]{0,47}$" }, description: { type: "string", minLength: 8, maxLength: 256 }, procedure: { type: "string", minLength: 40, maxLength: 4096 },
          evidence: { type: "array", maxItems: 16, items: { type: "string", maxLength: 2048 }, description: "Host skill evidence receipt ids from this run (24 hex). Optional: without them the run's own latest receipts are bound." },
          expectedRevision: { type: ["string", "null"], description: "null/omitted creates; the loaded revision updates." },
        } }, execute: (input, ctx) => this.save(ctx.sessionKey, input) });
    } };
  }
}

/**
 * Durable learning owner for a session key. Delegated workers (dispatch:/subagent:) learn for the
 * conversation that owns them, following a bounded parent chain; every other key stays its own scope.
 */
export function learningOwner(key: string, parentOf: (key: string) => string | undefined): string {
  let current = key;
  for (let depth = 0; depth < 8 && /^(?:dispatch|subagent):/.test(current); depth++) {
    const parent = parentOf(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return current;
}
