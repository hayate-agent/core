import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalSessions } from "../src/local-sessions.js";
import { test, type TestContext } from "node:test";
import { HarnessTuiChannel } from "../src/channels/tui.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";

// The TUI schedules frames independently from the events driving it. Wait for
// the expected frame, not for a timer that may fire before the next render.
function rendered(t: TestContext, ui: HarnessTuiChannel, expected: RegExp, rows?: number) {
  return t.waitFor(() => {
    const lines = (ui as unknown as { tui: { getScreenLines(): string[] } }).tui.getScreenLines();
    if (rows !== undefined) assert.equal(lines.length, rows);
    assert.match(lines.join("\n"), expected);
    return lines;
  }, { interval: 10, timeout: 5000 });
}

function terminal() {
  let input: (data: string) => void = () => {};
  let output = "";
  const noop = () => {};
  const t = {
    columns: 100, rows: 30, kittyProtocolActive: false,
    start: (cb: (data: string) => void) => { input = cb; }, stop: noop,
    drainInput: async () => {}, write: (text: string) => { output += text; },
    moveBy: noop, hideCursor: noop, showCursor: noop, clearLine: noop,
    clearFromCursor: noop, clearScreen: noop, setTitle: noop, setProgress: noop, setProgramStatus: noop,
  } satisfies Terminal;
  return { t, type: (s: string) => { for (const ch of s) input(ch); }, send: (s: string) => input(s), output: () => output };
}

test("TUI shows observed selection rather than configured defaults and resets next turn", async () => {
  const term = terminal(); term.t.columns = 220;
  const channel = new HarnessTuiChannel({ agent: "test", status: () => "running", model: () => "configured/default", quit: () => {}, terminal: term.t });
  await channel.start(async () => {});
  try {
    await channel.typing({ channel: "tui", target: "main" }, true);
    assert.match((channel as any).activityLabel(), /preparing model selection/);
    channel.turnEvent({ channel: "tui", target: "main" }, { type: "execution", selection: { model: "actual/worker", thinking: "off" } });
    assert.match((channel as any).activityLabel(), /model actual\/worker · reasoning off/);
    await channel.typing({ channel: "tui", target: "main" }, true);
    assert.match((channel as any).activityLabel(), /preparing model selection/);
    assert.doesNotMatch((channel as any).activityLabel(), /actual\/worker/);
  } finally { await channel.stop(); }
});

test("plugin UI supports input, selection, custom keyboard widgets and abort", async () => {
  const term = terminal();
  const channel = new HarnessTuiChannel({ agent: "test", status: () => "running", quit: () => {}, terminal: term.t });
  await assert.rejects(channel.pluginUI().prompt("offline"), /not running/);
  await channel.start(async () => {});
  const ui = channel.pluginUI();
  try {
    const input = ui.prompt("Enter value");
    term.type("hello\r");
    assert.equal(await input, "hello");
    const choice = ui.select("Choose", [{ id: "a", label: "A" }, { id: "b", label: "B" }]);
    term.type("\r");
    assert.equal(await choice, "a");
    const confirmation = ui.confirm("Confirm");
    term.type("\r");
    assert.equal(await confirmation, false);
    const custom = ui.custom("Custom form", { render: () => ["Press x"], handleInput: (key) => key === "x" ? { value: "selected" } : undefined });
    term.type("x");
    assert.equal(await custom, "selected");
    const cancelled = ui.custom("Cancel", { render: () => ["Escape cancels"], handleInput: () => {} });
    term.type("\u001b");
    await assert.rejects(cancelled, /cancelled/);
    const pending = ui.prompt("Pending");
    await channel.stop();
    await assert.rejects(pending, /cancelled/);
  } finally { await channel.stop(); }
});

test("plugin panels are bounded plain text and rendering failures do not break editor", async (t) => {
  const term = terminal();
  const ui = new HarnessTuiChannel({ agent: "test", status: () => "running", quit: () => {}, terminal: term.t,
    panels: () => [
      { name: "broken", render: () => { throw Error("private failure"); } },
      { name: "status", render: () => ["Plugin status: ready\u001b[2J", "x".repeat(1000), "third", "overflow"] },
    ],
  });
  try {
    await ui.start(async () => {});
    const screen = (await rendered(t, ui, /panel unavailable/)).join("\n");
    assert.match(screen, /Plugin status: ready/);
    assert.ok(!screen.includes("private failure"));
    assert.ok(!screen.includes("overflow"));
    assert.ok(!screen.includes("\u001b[2J"));
    assert.match(screen, /\/help/);
  } finally { await ui.stop(); }
});

test("fullscreen layout keeps the editor at the bottom after long output", async (t) => {
  const term = terminal();
  const ui = new HarnessTuiChannel({ agent: "test", status: () => "running", quit: () => {}, terminal: term.t });
  try {
    await ui.start(async () => {});
    await ui.send({ channel: "console", target: "local" }, Array.from({ length: 150 }, (_, i) => `Output line ${i}`).join("\n"));
    const screen = await rendered(t, ui, /Output line 149/, term.t.rows);
    // Inspect the rendered viewport, not merely presence of terminal escape sequences.
    assert.equal(screen.length, term.t.rows);
    assert.match(screen.join("\n"), /Output line 149/);
    assert.match(screen.slice(0, 3).join("\n"), /Hayate Agent/);
    assert.match(screen.slice(-8).join("\n"), /\/help/);
    assert.ok(!screen.some((line) => /Output line 0$/.test(line)));
  } finally { await ui.stop(); }
});

test("footer resolves the actual session model and reasoning before the first prompt", async (t) => {
  const term = terminal();
  let ready = false;
  let reasoning = "high";
  const ui = new HarnessTuiChannel({
    agent: "test", status: () => "running", terminal: term.t, quit: () => {},
    prepareSession: async () => { ready = true; },
    model: () => ready ? "provider/actual-model" : "unavailable",
    reasoning: () => reasoning,
  });
  try {
    await ui.start(async () => {});
    const model = /Model: provider\/actual-model · Reasoning: high/;
    assert.match((await rendered(t, ui, model)).at(-1)!, model);
    reasoning = "off";
    ui.note("Settings changed");
    assert.match((await rendered(t, ui, /Reasoning: off/)).at(-1)!, /Reasoning: off/);
  } finally { await ui.stop(); }
});

test("model footer stays below the editor and dialogs across output, resize and model changes", async (t) => {
  const term = terminal();
  let model = "provider/initial";
  const ui = new HarnessTuiChannel({ agent: "test", status: () => "running", model: () => model, quit: () => {}, terminal: term.t });
  try {
    await ui.start(async () => {});
    term.type("editor marker");
    await ui.send({ channel: "console", target: "local" }, "Long output\n".repeat(150));
    let lines = await rendered(t, ui, /editor marker/);
    assert.match(lines.at(-1)!, /Model: provider\/initial/);
    assert.ok(lines.findIndex((line) => line.includes("editor marker")) < lines.length - 1);
    assert.ok(lines.some((line) => line.includes("editor marker")));
    assert.ok(!lines.slice(0, 4).join("\n").includes("Model:"));
    for (const [columns, rows] of [[45, 16], [120, 40]]) {
      term.t.columns = columns!;
      term.t.rows = rows!;
      model = "provider/changed-" + "x".repeat(150);
      ui.note("Resize render");
      lines = await rendered(t, ui, /Model: provider\/changed/, rows);
      assert.equal(lines.length, rows);
      assert.match(lines.at(-1)!, /Model: provider\/changed/);
    }
    const pending = ui.pluginUI().prompt("Dialog marker");
    lines = await rendered(t, ui, /Dialog marker/);
    assert.match(lines.at(-1)!, /Model: provider\/changed/);
    assert.match(lines.slice(0, -1).join("\n"), /Dialog marker/);
    term.type("answer\r");
    assert.equal(await pending, "answer");
    lines = await rendered(t, ui, /editor marker/);
    assert.match(lines.at(-1)!, /Model: provider\/changed/);
    assert.match(lines.slice(0, -1).join("\n"), /editor marker/);
  } finally { await ui.stop(); }
});

test("TUI login masks secrets and does not submit credentials to the Harness", async (t) => {
  const term = terminal();
  let credential = "";
  let submitted = false;
  const ui = new HarnessTuiChannel({
    agent: "test", status: () => "running", quit: () => {}, terminal: term.t,
    login: async (dialog) => { credential = await dialog.prompt("API key", true); },
  });
  try {
    await ui.start(async () => { submitted = true; });
    term.type("/login\r");
    await rendered(t, ui, /API key/);
    term.type("test-private-key");
    await rendered(t, ui, /Secret: \*{16}/);
    term.type("\r");
    await t.waitFor(() => assert.equal(credential, "test-private-key"));
    assert.equal(submitted, false);
    assert.ok(!term.output().includes("test-private-key"));
  } finally { await ui.stop(); }
});

test("TUI submits into the actual Harness and displays its delivered answer", async (t) => {
  const term = terminal();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60000, busyMode: "queue", log: () => {} });
  let quit = false;
  const ui = new HarnessTuiChannel({ agent: "test-agent", status: () => "Queue: 0", quit: () => { quit = true; }, terminal: term.t });
  harness.addChannel(ui);
  try {
    await harness.start();
    term.type("hello\r");
    await harness.drained();
    await rendered(t, ui, /Hayate Agent/);
    assert.deepEqual(runtime.sessions.get("console:local")!.prompts, ["hello"]);
    term.type("/quit\r");
    assert.equal(quit, true);
    assert.match(term.output(), /Hayate Agent/);
  } finally { await harness.stop(); }
});

test("transcript follows output at the end, preserves reading position, and supports clickable/keyboard jump", async (t) => {
  const term = terminal();
  let status = "reading";
  const ui = new HarnessTuiChannel({ agent: "test", color: false, status: () => status, quit: () => {}, terminal: term.t });
  const address = { channel: "console", target: "local" };
  const tui = (ui as any).tui;
  const scroll = (ui as any).conversationScroll;
  const screen = async (expected: RegExp) => (await rendered(t, ui, expected)).map(stripTerminalSequences);
  try {
    await ui.start(async () => {});
    await ui.send(address, "```text\n" + Array.from({ length: 120 }, (_, i) => `history-${i}`).join("\n") + "\n```");
    await screen(/history-119/);
    assert.equal(scroll.isFollowingEnd, true);
    tui.scrollBy(-15);
    await screen(/Jump to latest/);
    assert.equal(scroll.isFollowingEnd, false);
    const top = scroll.scrollTop;
    // The jump indicator is already visible. Require the frame after send.
    status = "new message received";
    await ui.send(address, "New output while reading history");
    let lines = await screen(/new message received/);
    assert.equal(scroll.scrollTop, top);
    assert.ok(!lines.join("\n").includes("New output while reading history"));
    const y = lines.findIndex((line) => line.includes("Jump to latest"));
    assert.ok(y >= 0, "jump indicator is visible while reading older content");
    const x = lines[y]!.indexOf("Jump to latest");
    term.send(`\x1b[<0;${x + 1};${y + 1}M`);
    term.send(`\x1b[<0;${x + 1};${y + 1}m`);
    lines = await screen(/New output while reading history/);
    assert.equal(scroll.isFollowingEnd, true);
    assert.match(lines.join("\n"), /New output while reading history/);
    assert.ok(!lines.join("\n").includes("Jump to latest"));
    tui.scrollBy(-10); await screen(/Jump to latest/);
    term.send("\x1b[1;5F");
    await screen(/New output while reading history/);
    assert.equal(scroll.isFollowingEnd, true, "Ctrl+End resumes following");
    await ui.send(address, "Latest tail");
    await screen(/Latest tail/);
  } finally { await ui.stop(); }
});

test("working indicator is visible while the SDK session is still opening", async (t) => {
  const term = terminal();
  const runtime = new FakeRuntime();
  const open = runtime.open.bind(runtime);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  runtime.open = async (key, options) => { await gate; return open(key, options); };
  const harness = new Harness({ runtime, tickMs: 60000, busyMode: "queue", log: () => {} });
  const ui = new HarnessTuiChannel({ agent: "test", status: () => "running", quit: () => {}, terminal: term.t });
  harness.addChannel(ui);
  try {
    await harness.start();
    term.type("hello\r");
    await rendered(t, ui, /Working/);
    assert.equal(runtime.opened.length, 0);
    release();
    await harness.drained();
    await rendered(t, ui, /Done/);
  } finally { release(); await harness.stop(); }
});

test("activity stays out of chat, streams visibly, handles parallel tools and marks failures", async (t) => {
  const term = terminal();
  let queued = 0;
  const ui = new HarnessTuiChannel({ agent: "agent", color: false, status: () => "running", quit: () => {}, terminal: term.t,
    workState: () => ({ running: false, queued }) });
  const address = { channel: "console", target: "local" };
  try {
    await ui.start(async () => {});
    await ui.typing(address, true);
    await rendered(t, ui, /Working/);
    queued = 2;
    ui.turnEvent(address, { type: "tool", phase: "start", name: "bash" });
    ui.turnEvent(address, { type: "tool", phase: "start", name: "bash" });
    await rendered(t, ui, /bash ×2/);
    await rendered(t, ui, /2 queued/);
    ui.turnEvent(address, { type: "tool", phase: "end", name: "bash" });
    await rendered(t, ui, /Running: bash(?! ×2)/);
    ui.turnEvent(address, { type: "tool", phase: "end", name: "bash", error: true });
    await rendered(t, ui, /1 failed/);
    ui.turnEvent(address, { type: "text", delta: "Live answer before completion" });
    await rendered(t, ui, /Live answer before completion/);
    await rendered(t, ui, /Writing response/);
    await ui.typing(address, false);
    queued = 0;
    await ui.send(address, "Provider unavailable", { outcome: "failed" });
    const finished = (await rendered(t, ui, /✕ Failed/)).join("\n");
    assert.match(finished, /✕ Provider unavailable/);
    assert.match(finished, /✕ Failed/);
    assert.ok(!finished.includes("Tool bash: start"));
    assert.ok(!(ui as any).lines.some((entry: { text: string }) => entry.text.includes("Tool")));
    assert.ok(!finished.includes("agent:"));
    await ui.typing(address, true);
    assert.ok(!(await rendered(t, ui, /Working/)).join("\n").includes("tools completed"), "next turn resets activity counters");
  } finally { await ui.stop(); }
});

test("local TUI isolates sessions, blocks busy switches, restores visible history and filters foreign replies", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "harness-local-ui-"));
  const sessions = await LocalSessions.open(home, home);
  const first = await sessions.create("Original");
  const dir = path.join(home, "sessions", first.key);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "2026.jsonl"), JSON.stringify({ id: "m", parentId: null, message: { role: "user", content: "visible previous history" } }));
  const term = terminal();
  const inputs: Array<{ sessionKey: string; replyTo?: { target: string } }> = [];
  let idle = true;
  const ui = new HarnessTuiChannel({ agent: "test", status: () => "running", quit: () => {}, terminal: term.t, sessions, canSwitchSession: () => idle });
  try {
    await ui.start(async (input) => { inputs.push(input); });
    term.type("one\r");
    assert.equal(inputs[0]!.sessionKey, first.key);
    assert.equal(inputs[0]!.replyTo!.target, first.key);
    idle = false;
    term.type("/new blocked\r");
    await rendered(t, ui, /Cannot switch sessions/);
    assert.equal(sessions.current?.id, first.id);
    idle = true;
    term.type("/new Second\r");
    await rendered(t, ui, /· Second/);
    const second = sessions.current!;
    assert.notEqual(second.id, first.id);
    term.type("two\r");
    assert.equal(inputs[1]!.sessionKey, second.key);
    await ui.send({ channel: "console", target: first.key }, "foreign secret answer");
    assert.ok(!(await rendered(t, ui, /two/)).join("\n").includes("foreign secret answer"));
    term.type(`/resume ${first.id}\r`);
    await rendered(t, ui, /visible previous history/);
    assert.equal(sessions.current?.id, first.id);
    term.type("/title Renamed\r");
    await rendered(t, ui, /Session title: Renamed/);
    assert.equal(sessions.current?.title, "Renamed");
    term.type("three\r");
    assert.equal(inputs[2]!.sessionKey, first.key);
    assert.equal(inputs.length, 3, "session UI commands never become model prompts");
  } finally { await ui.stop(); await rm(home, { recursive: true, force: true }); }
});


test("routine status replaces the footer without adding conversation messages", async (t) => {
  const term = terminal();
  const ui = new HarnessTuiChannel({ agent: "test", status: () => "running", quit: () => {}, terminal: term.t });
  const to = { channel: "console", target: "local" };
  try {
    await ui.start(async () => {});
    await ui.send(to, "worker started", { presentation: "progress", progressId: "worker" });
    await ui.send(to, "worker recovering", { presentation: "progress", progressId: "worker" });
    assert.equal((ui as any).lines.length, 0);
    await rendered(t, ui, /worker recovering/);
    await ui.send(to, "actual result");
    assert.equal((ui as any).lines.length, 1);
    assert.equal((ui as any).routineStatus, "");
  } finally { await ui.stop(); }
});
