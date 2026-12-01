import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseBenchmarkSuite } from "../src/benchmark/suite.js";

function suite(contents: string, reference: boolean) {
  return { name: "unicode", cases: [{ id: "roundtrip", task: "Repair file", model: "homelab/qwen3.8-27b-coder", thinking: "xhigh",
    fixtures: [{ path: "data.txt", contents: reference ? "initial" : contents }],
    ...(reference ? { referenceSolution: [{ path: "data.txt", contents }] } : {}) }] };
}
const invalid = ["\ud800", "\udfff", "a\ud800z", "\ud800\ud800", "\udc00\ud800", "😀\udfff"];
const valid = ["", "ASCII\n", "Grüße", "e\u0301", "😀", "𐐀𐐁", "\ufffd", "\ud7ff\ue000", "\udbff\udfff"];
for (const reference of [false, true]) {
  for (const [i, contents] of invalid.entries()) test(`reject malformed ${reference ? "reference" : "fixture"} content ${i}`, () => {
    assert.throws(() => parseBenchmarkSuite(suite(contents, reference)), /contents/);
  });
  for (const [i, contents] of valid.entries()) test(`preserve UTF-8 roundtrip ${reference ? "reference" : "fixture"} content ${i}`, async () => {
    const parsed = parseBenchmarkSuite(suite(contents, reference)).cases[0]!;
    const file = (reference ? parsed.referenceSolution! : parsed.fixtures)[0]!;
    assert.equal(file.contents, contents);
    const dir = await mkdtemp(path.join(tmpdir(), "unicode-content-"));
    try {
      await writeFile(path.join(dir, file.path), file.contents, "utf8");
      assert.equal(await readFile(path.join(dir, file.path), "utf8"), contents);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
