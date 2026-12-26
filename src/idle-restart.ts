/** Automatic software activation waits for a quiet moment instead of aborting
 * running turns. An explicit operator restart never goes through this gate. */
export const IDLE_RESTART_MAX_WAIT_MS = 5 * 60_000;
/** Accepted range for the configurable maximum idle wait (seconds). 0 = restart immediately. */
export const IDLE_RESTART_MAX_WAIT_LIMIT_SECONDS = 3600;
export function validIdleRestartWaitSeconds(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= IDLE_RESTART_MAX_WAIT_LIMIT_SECONDS;
}
/** Extra time for a cooperative handoff before the normal durable restart. */
export const UPDATE_DRAIN_GRACE_MS = 60_000;
export const IDLE_RESTART_POLL_MS = 2_000;
/** Idle must hold for this long, so back-to-back turns are not cut between two prompts. */
export const IDLE_RESTART_SETTLE_MS = 5_000;

export interface IdleRestartOptions {
  isIdle: () => boolean;
  /** Give active dispatcher work a bounded chance to checkpoint first. */
  dispatcherBusy?: () => boolean;
  /** Stop new claims and park existing ones at their next durable boundary. */
  beginDrain?: () => void;
  /** Release the claim fence if live policy withdraws the deadline. */
  endDrain?: () => void;
  /** Optional live installation policy: never turn a timeout into an interrupted turn. */
  requireIdle?: () => boolean;
  restart: (reason: "idle" | "max-wait") => void | Promise<void>;
  log?: (message: string) => void;
  now?: () => number;
  /** Read on every check, so a live setting change applies to a restart already waiting. */
  maxWaitMs?: number | (() => number);
  /** Optional refresh before each limit check (e.g. reload runtime settings); failures are ignored. */
  beforeCheck?: () => Promise<void>;
  pollMs?: number;
  settleMs?: number;
}

/** Single waiter: repeated prepared notices extend nothing and start no second timer. */
export class IdleRestartGate {
  private waiting?: Promise<void>;
  private cancelled = false;
  private timer?: ReturnType<typeof setTimeout>;
  private wake?: () => void;
  constructor(private readonly opts: IdleRestartOptions) {}

  get pending(): boolean { return !!this.waiting; }

  request(): Promise<void> {
    if (this.waiting) return this.waiting;
    const now = this.opts.now ?? (() => performance.now());
    const maxWaitOf = () => { const v = this.opts.maxWaitMs; return typeof v === "function" ? v() : v ?? IDLE_RESTART_MAX_WAIT_MS; };
    const poll = this.opts.pollMs ?? IDLE_RESTART_POLL_MS;
    const settle = this.opts.settleMs ?? IDLE_RESTART_SETTLE_MS;
    const started = now();
    this.waiting = (async () => {
      let idleSince: number | undefined;
      let announced = false, overdue = false;
      let drainUntil: number | undefined;
      while (!this.cancelled) {
        if (this.opts.beforeCheck) await this.opts.beforeCheck().catch(() => {});
        if (this.cancelled) return;
        // Sample policy and occupancy together after the last asynchronous boundary.
        const at = now();
        const busy = this.opts.dispatcherBusy?.() === true;
        const requireIdle = this.opts.requireIdle?.() === true;
        const maxWait = maxWaitOf();
        const due = at - started >= maxWait;
        if (drainUntil !== undefined && (requireIdle || !due)) {
          drainUntil = undefined;
          this.opts.endDrain?.();
        }
        if (busy && due && !requireIdle && drainUntil === undefined) {
          drainUntil = at + UPDATE_DRAIN_GRACE_MS;
          this.opts.beginDrain?.();
          this.opts.log?.(`[lifecycle] waiting up to ${UPDATE_DRAIN_GRACE_MS / 1000} s for dispatcher checkpoints`);
        }
        if (!busy && this.opts.isIdle()) {
          idleSince ??= at;
          if (at - idleSince >= settle) { await this.opts.restart("idle"); return; }
        } else {
          idleSince = undefined;
          if (!announced) { announced = true; this.opts.log?.("[lifecycle] update prepared; restart deferred until no turn is running"); }
        }
        if (due && requireIdle) {
          if (!overdue) this.opts.log?.("[lifecycle] update wait exceeded; idle-only policy protects running work; /restart remains explicit");
          overdue = true;
        } else if (due && (!busy || (drainUntil !== undefined && at >= drainUntil))) {
          if (busy) this.opts.log?.("[lifecycle] dispatcher grace expired; requesting durable restart");
          this.opts.log?.(`[lifecycle] no idle moment within ${Math.round(maxWait / 1000)} s; restarting with bounded drain`);
          await this.opts.restart("max-wait");
          return;
        }
        await new Promise<void>(resolve => {
          this.wake = resolve;
          this.timer = setTimeout(resolve, idleSince === undefined ? poll : Math.min(poll, settle));
          this.timer.unref?.();
        });
        this.wake = undefined;
      }
    })().finally(() => { this.waiting = undefined; });
    return this.waiting;
  }

  cancel(): void {
    this.cancelled = true;
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
  }
}
