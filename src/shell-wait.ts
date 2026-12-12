import { ToolGuardError } from "./tool-guard-error.js";

/** Estimate how long a shell command deliberately sleeps (polling/waiting), in seconds.
 * Heuristic and conservative: only literal `sleep N[smhd]` calls count, multiplied by the
 * iteration count of an enclosing literal loop (`for i in 1 2 3`, `$(seq A B)`, `{A..B}`).
 * A sleep inside `while`/`until` has no literal bound and counts 30 iterations. The value is
 * used to keep a conversation turn from blocking on a wait the host can schedule instead. */
export function shellSleepSeconds(command: string): number {
  let total = 0;
  // Split into loop bodies by keyword; evaluate the innermost literal multiplier per sleep.
  const sleeps = [...command.matchAll(/(?:^|[\s;&|(`])sleep\s+(\d+(?:\.\d+)?)([smhd]?)\b/g)];
  for (const match of sleeps) {
    const unit = ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[match[2] ?? ""] ?? 1;
    const seconds = Number(match[1]) * unit;
    total += seconds * loopMultiplier(command.slice(0, match.index));
  }
  return total;
}

function loopMultiplier(prefix: string): number {
  // Innermost still-open loop before this sleep: count `do` openers minus `done` closers.
  const tokens = [...prefix.matchAll(/\b(for|while|until)\b([\s\S]*?)\bdo\b|\bdone\b/g)];
  const open: string[] = [];
  for (const token of tokens) {
    if (token[0] === "done") open.pop();
    else open.push(token[0]);
  }
  let multiplier = 1;
  for (const loop of open) multiplier *= iterations(loop);
  return Math.min(multiplier, 10_000);
}

function iterations(loop: string): number {
  if (/^(while|until)\b/.test(loop)) return 30;
  const seq = loop.match(/\$\(\s*seq\s+(?:(\d+)\s+)?(?:(\d+)\s+)?(\d+)\s*\)/);
  if (seq) {
    const numbers = [seq[1], seq[2], seq[3]].filter((value): value is string => value !== undefined).map(Number);
    const [first, step, last] = numbers.length === 3 ? numbers : numbers.length === 2 ? [numbers[0]!, 1, numbers[1]!] : [1, 1, numbers[0]!];
    return step! > 0 && last! >= first! ? Math.floor((last! - first!) / step!) + 1 : 1;
  }
  const brace = loop.match(/\{(\d+)\.\.(\d+)\}/);
  if (brace) return Math.abs(Number(brace[2]) - Number(brace[1])) + 1;
  const list = loop.match(/^for\s+\w+\s+in\s+([^;\n]*?)\s*(?:;|\n)?\s*do$/);
  if (list) return Math.max(1, list[1]!.trim().split(/\s+/).filter(Boolean).length);
  return 30;
}

/** Refuse a shell command that would block a conversation turn sleeping longer than
 * `maxSeconds`. Dispatcher workers and subagents are exempt: they do not hold the
 * operator's conversation and have no background-job tool. */
export function guardShellWait(sessionKey: string, tool: string, input: unknown, maxSeconds: number): void {
  if (!maxSeconds || tool !== "bash" || /^(dispatch|subagent):/.test(sessionKey)) return;
  const command = (input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string") return;
  const seconds = shellSleepSeconds(command);
  if (seconds > maxSeconds) throw new ToolGuardError("wait_polling", `Shell command sleeps ~${Math.round(seconds)} s (limit ${maxSeconds} s)`);
}
