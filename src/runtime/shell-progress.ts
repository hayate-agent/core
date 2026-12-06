import { createHash } from 'node:crypto';
import type { BashOperations } from '@earendil-works/pi-coding-agent';

/** A liveness safety net, NOT semantic task progress. Output is never evidence of
 * task completion. Repeated identical chunks cannot keep a stuck process alive.
 * Cancellation goes to the existing SDK process-group cleanup; no retry here. */
export function progressShellOperations(base: BashOperations, idleMs: number): BashOperations {
  return { async exec(command, cwd, options) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const seen = new Set<string>();
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; controller.abort(); }, idleMs);
      timer.unref?.();
    };
    arm();
    try {
      return await base.exec(command, cwd, { ...options, signal, onData(data) {
        if (data.length) {
          const signature = createHash('sha256').update(data).digest('hex');
          if (!seen.has(signature)) {
            seen.add(signature);
            if (seen.size > 256) seen.delete(seen.values().next().value!);
            arm();
          }
        }
        options.onData(data);
      } });
    } finally {
      clearTimeout(timer);
      if (stalled) throw Error(`Shell made no new output for ${idleMs / 1000}s and was cancelled. Effects may have occurred; inspect state before retrying. Narrow the operation or set an explicit idleTimeout for legitimately silent work. This does not complete or cancel the operator task.`);
    }
  } };
}
