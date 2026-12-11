/** Resolve a human-readable source version without borrowing unrelated release tags.
 * Only whole-project vX.Y.Z tags count (not e.g. overlay-v0.4.2).
 * The nearest tagged commit in the bounded checked-out history is a development
 * base, never an assertion that the installed commit is that published release.
 */
export function sourceVersion(revision: string, tags: string, history: string, packageVersion?: string): string {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("Invalid source revision");
  const names = new Map<string, { direct?: string; peeled?: string; version: string }>();
  for (const line of tags.split("\n")) {
    const match = /^([a-f0-9]{40})\s+refs\/tags\/(v(\d+\.\d+\.\d+))(\^\{\})?$/.exec(line.trim());
    if (!match) continue;
    const entry = names.get(match[2]!) ?? { version: match[3]! };
    if (match[4]) entry.peeled = match[1]; else entry.direct = match[1];
    names.set(match[2]!, entry);
  }
  const versions = new Map<string, string[]>();
  for (const entry of names.values()) {
    const commit = entry.peeled ?? entry.direct;
    if (commit) {
      const bucket = versions.get(commit);
      if (bucket) bucket.push(entry.version);
      else versions.set(commit, [entry.version]);
    }
  }
  const commits = [revision, ...history.split(/\s+/).filter(value => /^[a-f0-9]{40}$/.test(value))];
  for (const commit of commits) {
    const candidates = versions.get(commit);
    if (!candidates?.length) continue;
    const compare = (a: string, b: string) => {
      // Release components are decimal integers, not floating-point values.
      // Compare normalized decimal strings to retain precision at any length.
      const x = a.split("."), y = b.split(".");
      for (let i = 0; i < 3; i++) {
        const left = x[i]!.replace(/^0+(?=\d)/, "");
        const right = y[i]!.replace(/^0+(?=\d)/, "");
        if (left.length !== right.length) return right.length - left.length;
        if (left !== right) return left < right ? 1 : -1;
      }
      return 0;
    };
    let version = candidates[0]!;
    for (let i = 1; i < candidates.length; i++) {
      if (compare(candidates[i]!, version) < 0) version = candidates[i]!;
    }
    return commit === revision ? version : `${version}+dev.${revision.slice(0, 12)}`;
  }
  const base = packageVersion && /^\d+\.\d+\.\d+$/.test(packageVersion) ? packageVersion : "0.0.0";
  return `${base}+git.${revision.slice(0, 12)}`;
}
