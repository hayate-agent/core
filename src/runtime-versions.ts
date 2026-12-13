import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileDurable } from "./durable.js";
import { BUILD_INFO } from "./build-info.js";
import { readSoftwareVersions } from "./component-versions.js";

export interface ActiveVersion {
  component: "core" | "plugins-bundled" | "plugins-overlay";
  revision: string;
  version?: string;
  variant?: string;
  artifact?: string;
  notes?: string[];
  fromRevision?: string;
}
const MAX_STATE_BYTES = 192 * 1024;
interface VersionChange { before?: ActiveVersion; after: ActiveVersion; rollback?: boolean }
interface VersionEvent { sequence: number; at: number; changes: VersionChange[] }
interface VersionSnapshot { schema: 1; installation: string; sequence: number; active: ActiveVersion[]; events: VersionEvent[] }
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v) && !/^0+$/.test(v);
const version = (v: unknown): v is string => typeof v === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,109}$/.test(v);
const binding = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const HISTORY = 12;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function smallText(file: string, limit: number): Promise<string> {
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > limit) throw Error("Invalid runtime metadata file");
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead > limit) throw Error("Runtime metadata exceeds limit");
    return bytes.toString("utf8", 0, bytesRead);
  } finally { await fd.close(); }
}
const textNotes = (notes: unknown): string[] | undefined => Array.isArray(notes) && notes.length > 0 && notes.length <= 8 &&
  notes.every(line => typeof line === "string" && line.trim() && line.length <= 220 && !/[\x00-\x1f\x7f]/.test(line)) ? notes : undefined;
async function readNotes(file: string, revision: string, component: string, variant?: string): Promise<Pick<ActiveVersion, "notes" | "fromRevision"> | undefined> {
  try {
    const data = JSON.parse(await smallText(file, 8192));
    if (data.schema === 1 && data.revision === revision && data.component === component && data.variant === variant) {
      const notes = textNotes(data.notes);
      if (notes) return { notes, ...(sha(data.fromRevision) ? { fromRevision: data.fromRevision } : {}) };
    }
  } catch { /* Older builds may lack notes. */ }
  return undefined;
}

/** Resolve provenance from the actual entrypoint, not a mutable current link, candidate, or registry head. */
export async function activeOverlay(location: string): Promise<ActiveVersion | undefined> {
  let entry: string;
  try { entry = await realpath(location); } catch { return undefined; }
  let root = path.dirname(entry);
  for (let depth = 0; depth < 4; depth++, root = path.dirname(root)) {
    if (path.dirname(root) === root) break;
    const marker = path.join(root, "shared", "plugin-source-revision.txt");
    try {
      const revision = (await smallText(marker, 128)).trim();
      if (!sha(revision)) continue;
      let label: string | undefined, variant: string | undefined;
      try {
        const info = JSON.parse(await smallText(path.join(root, "shared", "plugin-runtime-build.json"), 8192));
        if (info.schema === 1 && info.revision === revision) {
          if (version(info.version)) label = info.version;
          if (binding(info.variant)) variant = info.variant;
        }
      } catch { /* A verified archive revision is enough to identify an untagged overlay. */ }
      // Native installer above binds selected source and variant. Fleet and
      // catalog assets carry verified release identities from their installers.
      let artifact: string | undefined;
      try {
        const installed = JSON.parse(await smallText(path.join(root, "installed.json"), 8192));
        if (/^overlay-v\d+\.\d+\.\d+$/.test(installed.release) && binding(installed.sha256)) {
          artifact = installed.sha256; label ??= installed.release;
        }
      } catch { /* Optional, not all overlays have this receipt. */ }
      const catalog = /^(overlay-v\d+\.\d+\.\d+)-([a-f0-9]{12})(?:-[a-f0-9]{8})?$/.exec(path.basename(root));
      if (catalog) { label ??= catalog[1]; artifact ??= catalog[2]; }
      const notes = await readNotes(path.join(root, "shared", "plugin-release-notes.json"), revision, "plugins", variant);
      return { component: "plugins-overlay", revision, ...(label ? { version: label } : {}), ...(variant ? { variant } : {}), ...(artifact ? { artifact } : {}), ...notes };
    } catch { /* Not the containing overlay. */ }
  }
  return undefined;
}

function clean(value: ActiveVersion): ActiveVersion | undefined {
  if (!value || !["core", "plugins-bundled", "plugins-overlay"].includes(value.component) || !sha(value.revision)) return undefined;
  const notes = textNotes(value.notes);
  return { component: value.component, revision: value.revision, ...(version(value.version) ? { version: value.version } : {}),
    ...(binding(value.variant) ? { variant: value.variant } : {}), ...(typeof value.artifact === "string" && /^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(value.artifact) ? { artifact: value.artifact } : {}), ...(notes ? { notes, ...(sha(value.fromRevision) ? { fromRevision: value.fromRevision } : {}) } : {}) };
}
const same = (a: ActiveVersion, b: ActiveVersion) => a.component === b.component && a.revision === b.revision && a.variant === b.variant && a.artifact === b.artifact;

/** Single writer under the existing Core home lock. Only publish after successful runtime startup. */
export function createRuntimeVersions(home: string, now = Date.now) {
  const file = path.join(home, "runtime-version-history.json");
  let current: VersionSnapshot | undefined;
  let queue = Promise.resolve();
  const record = (input: ActiveVersion[]) => {
    const work = queue.then(async () => {
      const active = input.slice(0, 8).map(clean).filter((value): value is ActiveVersion => !!value);
      if (!active.length) return;
      let stored = current;
      if (!stored) {
        try {
          const parsed = JSON.parse(await smallText(file, MAX_STATE_BYTES));
          if (parsed.schema === 1 && typeof parsed.installation === "string" && uuid.test(parsed.installation) && Number.isSafeInteger(parsed.sequence) && parsed.sequence >= 0 && Array.isArray(parsed.active) && Array.isArray(parsed.events)) stored = parsed as VersionSnapshot;
        } catch { /* No trustworthy baseline. */ }
      }
      const before = (stored?.active ?? []).slice(0, 8).map(clean).filter((value): value is ActiveVersion => !!value);
      const changes: VersionChange[] = [];
      if (stored) for (const after of active) {
        if (before.some(previous => same(previous, after))) continue;
        const previous = before.filter(candidate => candidate.component === after.component && !active.some(item => same(candidate, item)));
        const comparable = previous.length === 1 && active.filter(item => item.component === after.component).length === 1 ? previous[0] : undefined;
        const rollback = !!comparable && after.revision !== comparable.revision && !after.variant && !comparable.variant && comparable.fromRevision === after.revision &&
          (!after.artifact && !comparable.artifact || stored.events.slice(-HISTORY).some(event => Array.isArray(event?.changes) && event.changes.slice(0, 8).some(change => change?.after && same(change.after, after))));
        changes.push({ ...(comparable ? { before: { ...comparable, notes: undefined } } : {}), after, ...(rollback ? { rollback } : {}) });
      }
      const sequence = (stored?.sequence ?? 0) + (changes.length ? 1 : 0);
      const events = (stored?.events ?? []).slice(-HISTORY).filter(event => event && Number.isSafeInteger(event.sequence) && Number.isFinite(event.at) && Array.isArray(event.changes)).map(event => ({
        sequence: event.sequence, at: event.at, changes: event.changes.slice(0, 8).flatMap(change => {
          const after = clean(change?.after), before = change?.before && clean(change.before);
          return after ? [{ ...(before ? { before } : {}), after, ...(change.rollback === true ? { rollback: true } : {}) }] : [];
        }),
      }));
      if (changes.length) events.push({ sequence, at: now(), changes });
      const snapshot: VersionSnapshot = { schema: 1, installation: stored?.installation ?? randomUUID(), sequence, active, events: events.slice(-HISTORY) };
      while (Buffer.byteLength(JSON.stringify(snapshot)) >= MAX_STATE_BYTES && snapshot.events.length > 1) snapshot.events.shift();
      if (JSON.stringify(stored) !== JSON.stringify(snapshot)) {
        await mkdir(home, { recursive: true, mode: 0o700 });
        await writeFileDurable(file, JSON.stringify(snapshot) + "\n");
      }
      current = snapshot;
    });
    queue = work.catch(() => {});
    return work;
  };
  return { version: 1 as const, read: () => current && structuredClone(current), record };
}

export async function activeCoreVersions(overlays: readonly ActiveVersion[] = []): Promise<ActiveVersion[]> {
  const facts = readSoftwareVersions(BUILD_INFO);
  const result: ActiveVersion[] = [];
  const variant = BUILD_INFO.variant?.binding;
  const lockVariant = await smallText(fileURLToPath(new URL("../plugins.lock.json", import.meta.url)), 64 * 1024)
    .then(text => JSON.parse(text).variant?.binding).catch(() => undefined);
  const bundledVariant = binding(lockVariant) && lockVariant === variant ? lockVariant : undefined;
  // Standard native checkout builds do not have the launcher-managed root
  // receipt. Use only their build-time dist receipt, never Git HEAD at startup.
  const source = facts.revision === undefined ? await smallText(fileURLToPath(new URL("../dist/source-build-info.json", import.meta.url)), 8192)
    .then(text => JSON.parse(text)).catch(() => undefined) : undefined;
  const revision = facts.revision ?? source?.revision;
  if (sha(revision)) {
    const notes = await readNotes(fileURLToPath(new URL("./core-release-notes.json", import.meta.url)), revision, "core", variant);
    const label = variant ? facts.version.split("+")[0] + "+variant." + variant.slice(0, 12) : version(source?.version) ? source.version : facts.version;
    result.push({ component: "core", revision, version: label, ...(variant ? { variant } : {}), ...notes });
  }
  const bundled = facts.components?.plugins?.revision;
  if (sha(bundled)) {
    const notes = await readNotes(fileURLToPath(new URL("./bundled-plugin-release-notes.json", import.meta.url)), bundled, "plugins", bundledVariant);
    result.push({ component: "plugins-bundled", revision: bundled, ...(bundledVariant ? { variant: bundledVariant } : {}), ...notes });
  }
  for (const item of overlays) if (!result.some(known => same(known, item))) result.push(item);
  return result;
}
