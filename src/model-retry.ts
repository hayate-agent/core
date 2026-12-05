/**
 * Agent-level retry of transient upstream model-provider failures (HTTP 503,
 * overloaded, connection resets, ...). PI's session owns the actual retry loop
 * (which errors are transient, abortable backoff, status events); the host only
 * owns the POLICY, because PI's default (3 tries at 2s/4s/8s, ~14s in total) is
 * shorter than ordinary provider blips such as a Codex 503 episode.
 *
 * Delay before retry n (1-based) = min(baseDelayMs * 2^(n-1), maxDelayMs).
 * Defaults: 3s, 6s, 12s, 24s, 48s, 60s  => about 2.5 minutes of tolerance.
 */
export interface ModelRetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_MODEL_RETRY: Readonly<ModelRetryPolicy> = { maxRetries: 6, baseDelayMs: 3000, maxDelayMs: 60000 };

export function modelRetryPolicy(value: Partial<ModelRetryPolicy> | undefined): ModelRetryPolicy {
  if (value !== undefined && (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["maxRetries", "baseDelayMs", "maxDelayMs"].includes(key)))) {
    throw new Error("modelRetry must contain only maxRetries, baseDelayMs and maxDelayMs");
  }
  const policy = { ...DEFAULT_MODEL_RETRY, ...value };
  if (!Number.isSafeInteger(policy.maxRetries) || policy.maxRetries < 0 || policy.maxRetries > 20) {
    throw new Error("modelRetry.maxRetries must be an integer between 0 (no retry) and 20");
  }
  if (!Number.isSafeInteger(policy.baseDelayMs) || policy.baseDelayMs < 1 || policy.baseDelayMs > 600_000) {
    throw new Error("modelRetry.baseDelayMs must be an integer between 1 and 600000");
  }
  if (!Number.isSafeInteger(policy.maxDelayMs) || policy.maxDelayMs < policy.baseDelayMs || policy.maxDelayMs > 3_600_000) {
    throw new Error("modelRetry.maxDelayMs must be an integer between baseDelayMs and 3600000");
  }
  return policy;
}

/** Delay before the given 1-based retry; mirrors PI's exponential schedule. */
export function modelRetryDelayMs(policy: ModelRetryPolicy, attempt: number): number {
  const delay = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(Number.isFinite(delay) ? delay : Number.MAX_SAFE_INTEGER, policy.maxDelayMs);
}

/** In-memory PI settings override; never written to the user's settings files. */
export function modelRetryOverride(policy: ModelRetryPolicy): { retry: { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } } {
  return { retry: { enabled: policy.maxRetries > 0, maxRetries: policy.maxRetries, baseDelayMs: policy.baseDelayMs, maxAgentDelayMs: policy.maxDelayMs } };
}
