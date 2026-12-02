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
  assert.deepEqual(first.steps, [{ id: "p1", title: "Read the code", status: "done" }, { id: "p2", title: "Fix it [31m now", status: "running" }], "control characters and line breaks become single spaces");
  assert.equal(JSON.stringify(views.list("chat1")).includes("secret source text"), false, "sources are not exposed");
  assert.equal("receipts" in first || "sources" in first || "generation" in first, false, "no receipts, sources or authority fields");
});

test("orders and steps are bounded and cut", () => {
  const many = Array.from({ length: 30 }, (_, i) => task("t" + i, { original: "x".repeat(900), plan: Array.from({ length: 90 }, (_, j) => ({ id: "s" + j, title: "y".repeat(900), kind: "work", status: "open", sourceId: "s" })) }));
  const views = orderViews(store(many, { c: many.map(item => (item as { id: string }).id) })).list("c");
  assert.equal(views.length, 12); assert.equal(views[0].id, "t18", "the newest twelve");
  assert.equal(views[0].original.length, 300); assert.equal(views[0].steps.length, 60); assert.equal(views[0].steps[0].title.length, 300);
});

test("open orders carry their runtime state and the applicable operator command; closed ones none", () => {
  const states: Record<string, string> = { a: "angehalten (Rückfrage offen) – /orders start", b: "läuft", c: "läuft" };
  const views = orderViews(store([task("a"), task("b"), task("c", { operatorStatus: "done" }), task("d")], { k: ["a", "b", "c", "d"] }), id => states[id]).list("k");
  assert.deepEqual(views.map(v => [v.id, v.runtime, v.actions]), [["a", "angehalten (Rückfrage offen)", ["start"]], ["b", "läuft", ["stop"]], ["c", undefined, undefined], ["d", undefined, undefined]]);
});

test("a failing runtime probe hides only that order's state", () => {
  const views = orderViews(store([task("a"), task("b")], { k: ["a", "b"] }), id => { if (id === "a") throw Error("boom"); return "gestoppt"; }).list("k");
  assert.deepEqual(views.map(v => [v.id, v.runtime, v.actions]), [["a", undefined, undefined], ["b", "gestoppt", ["start"]]]);
});
