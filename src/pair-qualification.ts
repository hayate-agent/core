/** Installed-owner verification of release CI evidence. Candidates cannot
 * nominate a verifier or certify their own prepared.json. No browser on hosts. */
export interface PairQualificationPolicy { api: string; publisher: string }
export interface PairSubject { revisions: { plugins: string; webui: string }; sources: { plugins: { repository: string }; webui: { repository: string } }; variant?: unknown }
export function pairQualificationPolicy(value: unknown): PairQualificationPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid pair qualification policy");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some(k => !["api", "publisher"].includes(k)) || typeof p.api !== "string" || typeof p.publisher !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(p.publisher)) throw Error("Invalid pair qualification policy");
  const u = new URL(p.api);
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || !/^\/api\/v1\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(u.pathname)) throw Error("Invalid pair qualification API");
  return { api: u.href, publisher: p.publisher };
}
export async function verifyPairQualification(policy: PairQualificationPolicy | undefined, subject: PairSubject, signal?: AbortSignal, call: typeof fetch = fetch): Promise<void> {
  if (!policy) throw Error("Activated WebUI needs an owner-configured exact-pair qualification authority");
  const p = pairQualificationPolicy(policy), api = new URL(p.api);
  const prefix = api.pathname.replace("/api/v1/repos/", "/");
  // The trusted status is only meaningful for these exact source repositories.
  const webui = new URL(subject.sources.webui.repository), plugins = new URL(subject.sources.plugins.repository);
  if (subject.variant || webui.origin !== api.origin || plugins.origin !== api.origin || webui.pathname.replace(/\.git$/, "") !== prefix || plugins.pathname.replace(/\.git$/, "") !== prefix.replace(/\/[^/]+$/, "/plugins")) throw Error("Pair qualification source scope mismatch (variants require composed-payload evidence)");
  for (const sha of [subject.revisions.webui, subject.revisions.plugins]) if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("Invalid pair qualification revisions");
  const response = await call(p.api + "/statuses/" + subject.revisions.webui + "?limit=100", { redirect: "error", headers: { "User-Agent": "Hayate-Pair-Qualification/1.0", Accept: "application/json" }, signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15000)]) });
  if (!response.ok) throw Error("Exact pair qualification unavailable");
  // Bound the body before parsing, including servers that omit Content-Length.
  const reader = response.body?.getReader(); if (!reader) throw Error("Missing pair qualification response");
  const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 262144) throw Error("Pair qualification response too large"); chunks.push(value); } } finally { await reader.cancel().catch(() => {}); }
  const statuses = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(statuses)) throw Error("Invalid pair qualification response");
  const context = "hayate-pair-v1/plugins-" + subject.revisions.plugins;
  const latest = statuses.find(s => s?.context === context);
  const owner = prefix.split("/")[1];
  const runPrefix = api.origin + "/" + owner + "/overlays/actions/runs/";
  if (latest?.status !== "success" || latest?.creator?.login !== p.publisher || typeof latest.target_url !== "string" || !latest.target_url.startsWith(runPrefix) || !/^\d+$/.test(latest.target_url.slice(runPrefix.length))) throw Error("Exact source pair is not qualified by the trusted publisher");
}
