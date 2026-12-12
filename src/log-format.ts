import { format } from "node:util";

/** Service logs (stdout/stderr redirected to files by launchd/systemd/Docker) get an ISO
 * timestamp per line, and a message that repeats identically is reported once per window
 * with a count instead of thousands of times. Interactive terminals stay untouched. */
export interface LogFormatOptions {
  now?: () => number;
  /** Suppression window for identical lines (ms). */
  windowMs?: number;
}

/** Collapses identical lines within a window. A suppressed count is never lost: it is
 * emitted when the window of that message expires (flush), when the same message returns,
 * or when the entry has to make room (bounded memory). */
export class RepeatSuppressor {
  private last = new Map<string, { at: number; suppressed: number }>();
  constructor(private readonly windowMs = 60_000, private readonly now: () => number = Date.now,
    private readonly limit = 256) {}
  private summary(message: string, suppressed: number): string {
    return `(previous message repeated ${suppressed} more times) ${message}`;
  }
  /** Lines to emit for `message` right now. */
  admit(message: string): string[] {
    const at = this.now(), seen = this.last.get(message);
    if (seen && at - seen.at < this.windowMs) { seen.suppressed++; return []; }
    const out = seen?.suppressed ? [this.summary(message, seen.suppressed)] : [message];
    this.last.delete(message);
    this.last.set(message, { at, suppressed: 0 });
    // Bounded: evict the oldest entries, reporting what they still owe.
    while (this.last.size > this.limit) {
      const [oldest, entry] = this.last.entries().next().value as [string, { at: number; suppressed: number }];
      this.last.delete(oldest);
      if (entry.suppressed) out.unshift(this.summary(oldest, entry.suppressed));
    }
    return out;
  }
  /** Summaries of every message whose window has expired with suppressed repeats. */
  flush(force = false): string[] {
    const at = this.now(), out: string[] = [];
    for (const [message, entry] of this.last) {
      if (!force && at - entry.at < this.windowMs) continue;
      if (entry.suppressed) out.push(this.summary(message, entry.suppressed));
      this.last.delete(message);
    }
    return out;
  }
}

export function timestamped(line: string, at: number): string {
  const stamp = new Date(at).toISOString();
  return line.split("\n").map(part => `${stamp} ${part}`).join("\n");
}

/** Install once for a non-interactive service process. Returns an uninstall function. */
export function installServiceLogFormat(options: LogFormatOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? 60_000;
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  // One suppressor per stream: stdout never hides stderr lines, summaries go to their own stream.
  const streams = (["log", "info", "warn", "error"] as const).map(level => ({
    level, write: original[level], suppressor: new RepeatSuppressor(windowMs, now),
    tty: level === "log" || level === "info" ? process.stdout.isTTY : process.stderr.isTTY,
  }));
  const emit = (write: (...args: unknown[]) => void, lines: string[]) => { for (const line of lines) write(timestamped(line, now())); };
  for (const stream of streams) console[stream.level] = (...args: unknown[]) => {
    if (stream.tty) return stream.write(...args);
    emit(stream.write, stream.suppressor.admit(format(...args)));
  };
  const flush = (force = false) => { for (const stream of streams) emit(stream.write, stream.suppressor.flush(force)); };
  const timer = setInterval(() => flush(), windowMs);
  timer.unref?.();
  const onExit = () => flush(true);
  process.once("exit", onExit);
  return () => { clearInterval(timer); process.off("exit", onExit); onExit(); Object.assign(console, original); };
}
