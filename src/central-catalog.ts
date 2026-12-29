import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelMatrix } from "./model-matrix.js";

/** Central model list, delivered with the matrix. It adds models to an endpoint the agent is already
 * configured for; the endpoint, its credentials and every locally defined model stay the agent's own. */
export interface CentralCatalog {
  provider: string;
  baseUrl: string;
  models: { id: string; name?: string; reasoning: boolean; input: ("text" | "image")[]; contextWindow: number; maxTokens: number;
    /** Protocol facts of the model. Without them thinking levels the model rejects would be sent. */
    thinkingLevelMap?: Record<string, string | null>; compat?: Record<string, unknown> }[];
}
const normal = (url: string) => url.replace(/\/+$/, "");

export function centralModels(catalog: CentralCatalog, local: readonly { id: string; baseUrl: string }[]) {
  // No provider of that name, or one that points elsewhere: never redirect it or send its key to another host.
  if (!local.length || local.some((m) => normal(m.baseUrl) !== normal(catalog.baseUrl))) return [];
  const known = new Set(local.map((m) => m.id));
  return catalog.models.filter((m) => !known.has(m.id) && !known.has(`${catalog.provider}/${m.id}`));
}

/** Applied revision per runtime, so an unchanged catalog costs one comparison. */
const applied = new WeakMap<ModelRuntime, { key: string; provider: string }>();
export async function applyCentralCatalog(runtime: ModelRuntime, matrix: ModelMatrix | undefined, force = false): Promise<void> {
  const catalog = matrix?.catalog(), key = catalog ? JSON.stringify(catalog) : "", before = applied.get(runtime);
  if (!force && (before?.key ?? "") === key) return;
  if (before) {
    runtime.unregisterProvider(before.provider);
    applied.delete(runtime);
  }
  if (catalog) {
    const local = runtime.getModels(catalog.provider), added = centralModels(catalog, local);
    if (added.length) {
      const { baseUrl, api } = local[0]!;
      runtime.registerProvider(catalog.provider, { models: [...local, ...added.map((m) => ({
        id: m.id, name: m.name ?? m.id, reasoning: m.reasoning, input: m.input,
        contextWindow: m.contextWindow, maxTokens: m.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}), ...(m.compat ? { compat: m.compat } : {}),
        // Only listed fields are taken: an entry can never bring its own endpoint, headers or API.
        baseUrl, api,
      }))] as never });
    }
    // Remember the provider for a later replacement, but the revision only once it is usable.
    applied.set(runtime, { key: "pending", provider: catalog.provider });
  }
  await runtime.refresh({ allowNetwork: false });
  if (catalog) applied.set(runtime, { key, provider: catalog.provider });
}
