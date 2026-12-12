import test from "node:test";
import assert from "node:assert/strict";
import { orderViews } from "../src/order-views.js";

const task = (id: string, extra: object = {}) => ({ id, generation: 1, revision: 1, operatorStatus: "open" as const, original: `Order ${id}`, sources: [{ id: "s", text: "secret source text", at: 1, kind: "operator" as const }], lastOperatorAt: 5, createdAt: 1, scheduled: false, technical: { state: "open" as const }, receipts: [{ id: "r" }], ...extra });
const store = (tasks: object[], bindings: Record<string, string[]>) => ({ tasks: () => structuredClone(tasks) as never, sessionTaskIds: (key: string) => new Set(bindings[key] ?? []) });

test("a plugin sees only the orders bound to the conversation it asks for, as bounded plain data", () => {
  const views = orderViews(store([task("a", { plan: [{ id: "p1", title: "Read the code", kind: "work", status: "done", sourceId: "s" }, { id: "p2", title: "Fix it\n\u001b[31m now", kind: "work", status: "running", sourceId: "s" }] }), task("b"), task("c", { operatorStatus: "done" })], { chat1: ["a", "c"], chat2: ["b"] }));
  assert.deepEqual(views.list("chat1").map(order => [order.id, order.status]), [["a", "open"], ["c", "done"]]);
  assert.deepEqual(views.list("chat2").map(order => order.id), ["b"]);
  assert.deepEqual(views.list("nobody"), []); assert.deepEqual(views.list(""), []); assert.deepEqual(views.list(undefined as never), []);
  const [first] = views.list("chat1");
  assert.deepEqual(first.steps, [{ id: "p1", title: "Read the code", status: "done" }, { id: "p2", title: "Fix it [31m now", status: "open" }], "control characters are sanitized; a stored running claim without live ownership is not live work");
  assert.equal(JSON.stringify(views.list("chat1")).includes("secret source text"), false, "sources are not exposed");
  assert.equal("receipts" in first || "sources" in first || "generation" in first, false, "no receipts, sources or authority fields");
});

test("orders and steps are bounded and cut", () => {
  const many = Array.from({ length: 30 }, (_, i) => task("t" + i, { original: "x".repeat(900), plan: Array.from({ length: 90 }, (_, j) => ({ id: "s" + j, title: "y".repeat(900), kind: "work", status: "open", sourceId: "s" })) }));
  const views = orderViews(store(many, { c: many.map(item => (item as { id: string }).id) })).list("c");
  assert.equal(views.length, 12); assert.equal(views[0].id, "t18", "the newest twelve");
  assert.equal(views[0].original.length, 300); assert.equal(views[0].steps.length, 60); assert.equal(views[0].steps[0].title.length, 300);
});

test("recent closed orders cannot crowd an older open order out of the conversation view", () => {
  const all = [task("open"), ...Array.from({ length: 20 }, (_, i) => task(`closed-${i}`, { operatorStatus: "done" }))];
  const views = orderViews(store(all, { chat: all.map(order => order.id) })).list("chat");
  assert.equal(views.length, 12);
  assert.equal(views[0].id, "open");
  assert.equal(views.at(-1)?.id, "closed-19");
});

test("open orders carry their runtime state and the applicable operator command; closed ones none", () => {
  const states: Record<string, string> = { a: "angehalten (Rückfrage offen) – /orders start", b: "läuft", c: "läuft" };
  const views = orderViews(store([task("a"), task("b"), task("c", { operatorStatus: "done" }), task("d")], { k: ["a", "b", "c", "d"] }), id => states[id]).list("k");
  assert.deepEqual(views.map(v => [v.id, v.runtime, v.actions]), [["a", "angehalten (Rückfrage offen)", ["start"]], ["b", "läuft", ["stop"]], ["c", undefined, undefined], ["d", undefined, undefined]]);
});

test("stored running steps reflect execution ownership, not stale plan claims", () => {
  for (const runtime of ["läuft", "Worker aktiv", "wartet", "angehalten (Wartebedingung fehlt) – /orders start", "Prüfung ausstehend"]) {
    const data = task("a", { plan: [{ id: "p", title: "Dashboard", kind: "delivery", status: "running", sourceId: "s" }] });
    const view = orderViews(store([data], { k: ["a"] }), () => runtime).list("k")[0];
    assert.equal(view.steps[0].status, ["läuft", "Worker aktiv"].includes(runtime) ? "running" : runtime === "Prüfung ausstehend" ? "open" : "waiting");
    assert.equal(data.plan[0].status, "running", "presentation never rewrites acceptance evidence");
  }
});

test("orphaned running claims retain upstream unresolved-action evidence without probing twice", () => {
  const data = task("a", { plan: [{ id: "p", title: "Reconcile interrupted effect", kind: "work", status: "running", sourceId: "s" }] });
  let probes = 0;
  const unresolved = [{ turnId: "turn-1", id: "effect-1", name: "write", state: "unknown" as const }];
  const view = orderViews(store([data], { k: ["a"] }), () => { probes++; return "angehalten (ungeklärte Wirkung)"; }, () => unresolved).list("k")[0];
  assert.equal(probes, 1, "one coherent runtime snapshot per order");
  assert.equal(view.steps[0].status, "waiting");
  assert.deepEqual(view.unresolvedActions, unresolved, "unknown effects remain visible while the stale running claim is corrected");
  assert.equal(data.plan[0].status, "running", "presentation does not mutate the durable plan");
});

test("a failing runtime probe hides only that order's state", () => {
  const views = orderViews(store([task("a"), task("b")], { k: ["a", "b"] }), id => { if (id === "a") throw Error("boom"); return "gestoppt"; }).list("k");
  assert.deepEqual(views.map(v => [v.id, v.runtime, v.actions]), [["a", undefined, undefined], ["b", "gestoppt", ["start"]]]);
});

test("a chat-turn carrier is the chat turn itself, never listed as a job or order", async () => {
  const { ExecutionStore } = await import("../src/execution.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os"); const path = await import("node:path");
  const home = await mkdtemp(path.join(os.tmpdir(), "turn-carrier-view-"));
  try {
    const store = new ExecutionStore(path.join(home, "ledger.json")); await store.load();
    const carrier = await store.enrollTask("chat", `turn:${"a".repeat(64)}`, "Analysiere die Repos", "turn:x", "operator", undefined, true);
    const job = await store.enrollTask("chat", "job-1", "Report tonight", "job-1", "operator", undefined, true);
    assert.deepEqual([...store.turnCarrierTaskIds("chat")], [carrier.id]);
    assert.deepEqual(store.turnCarrierTaskIds("other").size, 0);
    assert.deepEqual(orderViews(store, () => undefined, () => [], true).list("chat").map(view => view.id), [job.id]);
    assert.deepEqual(orderViews(store).list("chat").map(view => view.id), [job.id]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
