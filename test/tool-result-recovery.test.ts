import assert from "node:assert/strict";
import { test } from "node:test";
import { missingRecordedResults, type RecoveryCall, type TranscriptCall, type TranscriptResult } from "../src/runtime/tool-result-recovery.js";

const calls: TranscriptCall[] = [{ id: "a", name: "write", arguments: { x: 1 } }, { id: "b", name: "read", arguments: {} }];
const evidence: RecoveryCall[] = [
  { id: "a", name: "write", state: "settled", input: { x: 1 }, result: { content: { content: [{ type: "text", text: "ok" }] }, isError: false } },
  { id: "b", name: "read", state: "settled", input: {}, result: { content: { content: [] }, isError: true } },
];
const results: TranscriptResult[] = evidence.map(item => ({ toolCallId: item.id, toolName: item.name, isError: item.result!.isError, result: item.result!.content }));

test("recover only the missing suffix of an exactly recorded parallel batch", () => {
  assert.deepEqual(missingRecordedResults(calls, evidence, []), results);
  assert.deepEqual(missingRecordedResults(calls, evidence, results.slice(0, 1)), results.slice(1));
  assert.deepEqual(missingRecordedResults(calls, evidence, results), []);
});

test("reject uncertainty, duplicate identities, changed inputs and transcript results", () => {
  assert.equal(missingRecordedResults(calls, [{ ...evidence[0]!, state: "pending" }, evidence[1]!], []), undefined);
  assert.equal(missingRecordedResults(calls, [...evidence, evidence[0]!], []), undefined);
  assert.equal(missingRecordedResults([{ ...calls[0]!, arguments: { x: 2 } }, calls[1]!], evidence, []), undefined);
  assert.equal(missingRecordedResults(calls, evidence, [results[1]!]), undefined);
  assert.equal(missingRecordedResults(calls, [...evidence, { id: "other", name: "write", state: "unknown" }], []), undefined);
  assert.equal(missingRecordedResults(calls, [{ ...evidence[0]!, result: { content: { content: [], terminate: true }, isError: false } }, evidence[1]!], []), undefined);
  assert.equal(missingRecordedResults(calls, [{ ...evidence[0]!, result: { content: {}, isError: false } }, evidence[1]!], []), undefined);
});

test("nested evidence is covered only by a unique completed top-level parent", () => {
  const nested: RecoveryCall = { id: "a/1", name: "nested", state: "settled", parentToolCallId: "a" };
  assert.deepEqual(missingRecordedResults(calls, [...evidence, nested], []), results);
  assert.deepEqual(missingRecordedResults(calls, [...evidence, nested, { id: "a/1/1", name: "nested", state: "settled", parentToolCallId: nested.id }], []), results);
  for (const state of ["pending", "unknown"] as const)
    assert.equal(missingRecordedResults(calls, [...evidence, { ...nested, state }], []), undefined);
  assert.equal(missingRecordedResults(calls, [...evidence, { ...nested, parentToolCallId: undefined }], []), undefined);
  assert.equal(missingRecordedResults(calls, [...evidence, { ...nested, parentToolCallId: "missing" }], []), undefined);
  assert.equal(missingRecordedResults(calls, [...evidence, { ...nested, parentToolCallId: "a/2" }, { id: "a/2", name: "nested", state: "settled", parentToolCallId: nested.id }], []), undefined);
  assert.equal(missingRecordedResults(calls, [{ ...evidence[0]!, state: "pending" }, evidence[1]!, { id: "a/1", name: "nested", state: "settled" }], []), undefined);
  const overlapping: RecoveryCall = { id: "a/1", name: "nested", state: "settled", input: {}, result: { content: { content: [] }, isError: false } };
  const ambiguousCalls = [calls[0]!, { id: "a/1", name: "nested", arguments: {} }];
  assert.equal(missingRecordedResults(ambiguousCalls, [evidence[0]!, overlapping], []), undefined);
  assert.equal(missingRecordedResults(ambiguousCalls, [evidence[0]!, overlapping, { id: "a/1/1", name: "nested", state: "pending" }], []), undefined);
});
