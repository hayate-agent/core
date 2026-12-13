import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { UpdateCommand } from "./software-updates.js";

export const publicReleaseSource = (component: string, repository: string) => [
  `https://git.vanillacore.net/harness/${component}`, `https://github.com/hayate-agent/${component}`,
].includes(repository.replace(/\.git$/, ""));
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);

export interface ReleaseNotes {
  schema: 1;
  component: "core" | "plugins" | "webui";
  revision: string;
  variant?: string;
  fromRevision?: string;
  notes: string[];
}

/** Optional editorial metadata delivered in the reviewed source/variant payload. */
export async function reviewedReleaseNotes(file: string, component: "core" | "plugins" | "webui", revision: string, variant?: string): Promise<ReleaseNotes | undefined> {
  try {
    const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.size > 8192) return undefined;
      const { buffer, bytesRead } = await fd.read(Buffer.alloc(8193), 0, 8193, 0);
      if (bytesRead > 8192) return undefined;
      const data = JSON.parse(buffer.toString("utf8", 0, bytesRead));
      if (data.schema !== 1 || data.component !== component || data.revision !== revision || data.variant !== variant ||
          !Array.isArray(data.notes) || data.notes.length === 0 || data.notes.length > 8 ||
          !data.notes.every((line: unknown) => typeof line === "string" && line.trim() && line.length <= 220 && !/[\x00-\x1f\x7f]/.test(line))) return undefined;
      return { schema: 1, component, revision, ...(variant ? { variant } : {}), ...(sha(data.fromRevision) ? { fromRevision: data.fromRevision } : {}), notes: data.notes as string[] };
    } finally { await fd.close(); }
  } catch { return undefined; }
}

/** Compare immutable public checkout objects. Never include a private recipe, remote URL or patch text. */
export async function compareRelease(run: UpdateCommand, cwd: string, component: "core" | "plugins" | "webui", revision: string,
  previous: string | undefined, signal: AbortSignal, paths: readonly string[] = []): Promise<ReleaseNotes> {
  if (!sha(revision)) throw Error("Invalid release revision");
  const git = (...args: string[]) => run("git", args, cwd, undefined, signal);
  const [head, parents] = (await git("show", "-s", "--format=%H%n%P", revision)).trim().split("\n");
  if (head !== revision) throw Error("Cannot verify changelog revision");
  const parent = parents?.split(" ")[0];
  let fromRevision = parent;
  if (sha(previous) && previous !== revision && previous !== parent) {
    const lineage = (await git("rev-list", "--first-parent", "--max-count=64", revision)).trim().split("\n");
    if (lineage.includes(previous)) fromRevision = previous;
  }
  if (!sha(fromRevision)) throw Error("No verified source comparison baseline");
  // Verify both commit trees first; a shallow boundary must not masquerade
  // as an empty range or include an older, unrelated title.
  await git("cat-file", "-e", `${fromRevision}^{tree}`);
  const output = paths.length
    ? (await git("log", "--first-parent", "--full-history", "--format=%s", "-9", `${fromRevision}..${revision}`, "--", ...paths)).trim()
    : (await git("log", "--first-parent", "--format=%s", "-9", `${fromRevision}..${revision}`)).trim();
  const subjects = output.split("\n").map(line => line.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 220)).filter(Boolean);
  const truncated = subjects.length > 8;
  const notes = [...new Set(subjects.slice(0, truncated ? 7 : 8))].reverse();
  if (truncated) notes.unshift("Earlier changes omitted from this bounded source comparison.");
  if (!notes.length) {
    // Prove the claims independently of shallow history/path-filtered log.
    const diff = (await git("diff", "--name-only", fromRevision, revision, "--", ...paths)).trim();
    if (diff) throw Error("Source changes lack comparison notes");
    notes.push(paths.length ? "No changes to the bundled plugin files in this source comparison." : "No source files changed in this comparison.");
  }
  return { schema: 1, component, revision, fromRevision, notes };
}
