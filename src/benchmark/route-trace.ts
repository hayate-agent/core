import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// A local benchmark wraps one isolated experiment. No files, global listener,
// retained messages or model requests. Concurrent branches share its monotonic clock.
type Phase =
  | 'ingress'
  | 'turn'
  | 'selection'
  | 'recall'
  | 'recall-end'
  | 'prompt'
  | 'prompt-end'
  | 'accepted'
  | 'slot'
  | 'plan'
  | 'plan-end'
  | 'classifier'
  | 'classifier-end'
  | 'tool-start'
  | 'tool-end'
  | 'report'
  | 'assessment'
  | 'assessment-end'
  | 'crosscheck'
  | 'crosscheck-end'
  | 'correction'
  | 'backoff'
  | 'handoff'
  | 'outbox'
  | 'delivery'
  | 'request'
  | 'usage'
  | 'gap';
const counters = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
type Counts = Record<(typeof counters)[number], number>;
type Price = Counts & { fixed?: number }; // USD per million tokens + USD per request
interface Mark {
  seq: number;
  ms: number;
  phase: Phase;
  ref?: string;
  model?: string;
  counts?: Counts;
}
const scope = new AsyncLocalStorage<RouteTrace>();
const safeModel = (value?: string) =>
  value && /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]{1,160}$/.test(value) && value.length <= 200 ? value : undefined;
export const trace = () => scope.getStore();
export class RouteTrace {
  private readonly start: number;
  private readonly events: Mark[] = [];
  private readonly calls = new Set<string>();
  private incomplete = false;
  private next = 0;
  constructor(private readonly clock: () => number = () => performance.now()) {
    try {
      this.start = clock();
    } catch {
      this.start = 0;
      this.incomplete = true;
    }
  }
  run<T>(work: () => T): T {
    return scope.run(this, work);
  }
  mark(phase: Phase, ref?: string, model?: string, counts?: Counts) {
    try {
      if (this.events.length >= 4096) {
        this.incomplete = true;
        return;
      }
      const ms = this.clock() - this.start;
      if (!Number.isFinite(ms) || ms < 0) {
        this.incomplete = true;
        return;
      }
      const id = ref && createHash('sha256').update(ref).digest('hex').slice(0, 20);
      this.events.push({
        seq: this.events.length,
        ms,
        phase,
        ...(id ? { ref: id } : {}),
        model: safeModel(model),
        ...(counts
          ? {
              counts: {
                input: counts.input,
                output: counts.output,
                cacheRead: counts.cacheRead,
                cacheWrite: counts.cacheWrite,
              },
            }
          : {}),
      });
    } catch {
      this.incomplete = true;
    }
  }
  request(model?: string) {
    const id = String(++this.next);
    this.mark('request', id, model);
    return (usage?: Partial<Counts>) => {
      try {
        if (this.calls.has(id)) return;
        if (!usage || !counters.every((k) => Number.isSafeInteger(usage[k]) && usage[k]! >= 0)) {
          this.mark('gap', id);
          return;
        }
        if (this.calls.size >= 4096) {
          this.incomplete = true;
          return;
        }
        this.calls.add(id);
        this.mark('usage', id, model, usage as Counts);
      } catch {
        this.incomplete = true;
      }
    };
  }
  report(prices: ReadonlyMap<string, Price> = new Map()) {
    const events = structuredClone(this.events);
    const tokens: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const first = (phase: Phase) => events.find((e) => e.phase === phase)?.ms;
    const start = first('ingress'),
      end = events.findLast((e) => e.phase === 'delivery')?.ms;
    const admission = events.find((e) => e.phase === 'accepted');
    const accepted = admission?.ms,
      tool = events.find((e) => e.phase === 'tool-start' && e.seq > (admission?.seq ?? -1))?.ms;
    const durations = (phase: Phase, stop: Phase) => {
      let ms = 0,
        missing = false;
      const starts = new Map<string | undefined, number[]>();
      for (const event of events) {
        if (event.phase === phase) {
          const stack = starts.get(event.ref) ?? [];
          stack.push(event.ms);
          starts.set(event.ref, stack);
        } else if (event.phase === stop) {
          const start = starts.get(event.ref)?.pop();
          if (start === undefined || event.ms < start) missing = true;
          else ms += event.ms - start;
        }
      }
      return missing || [...starts.values()].some((stack) => stack.length) ? null : ms;
    };
    const phaseMs = {
      recall: durations('recall', 'recall-end'),
      prompt: durations('prompt', 'prompt-end'),
      plan: durations('plan', 'plan-end'),
      classifier: durations('classifier', 'classifier-end'),
      tools: durations('tool-start', 'tool-end'),
      assessment: durations('assessment', 'assessment-end'),
      crosscheck: durations('crosscheck', 'crosscheck-end'),
    };
    const receipts = new Map(events.filter((e) => e.phase === 'request').map((e) => [e.ref, e.ms]));
    const requestMs = events.reduce(
      (sum, e) => (e.phase === 'usage' ? sum + e.ms - (receipts.get(e.ref) ?? e.ms) : sum),
      0,
    );
    let total = 0,
      unknown = this.incomplete || this.next !== this.calls.size || !this.next || events.some((e) => e.phase === 'gap');
    for (const e of events)
      if (e.phase === 'usage' && e.counts) {
        const price = e.model ? prices.get(e.model) : undefined;
        for (const k of counters) {
          tokens[k] += e.counts[k];
          if (!price || !Number.isFinite(price[k]) || price[k] < 0) unknown = true;
          else total += (price[k] * e.counts[k]) / 1e6;
        }
        if (price?.fixed !== undefined) {
          if (price.fixed < 0 || !Number.isFinite(price.fixed)) unknown = true;
          else total += price.fixed;
        }
      }
    return {
      events,
      tokens,
      phaseMs,
      requestMs,
      requests: this.next,
      missingReceipts: this.next - this.calls.size,
      usd: unknown || !Number.isFinite(total) ? null : total,
      elapsedMs: start === undefined || end === undefined || end < start ? null : end - start,
      firstToolMs: tool === undefined || (accepted ?? start) === undefined ? null : tool - (accepted ?? start)!,
    };
  }
}
