import assert from "node:assert/strict";
import { test } from "node:test";
import { projectToolResultPrefixes, pruningPolicy } from "../src/tool-result-pruning.js";

const policy = pruningPolicy({ proactivePruneTokens: 1, minResultChars: 300, maxResultChars: 256 });
const fixtures = [
  { name: "larger ASCII", source: "a".repeat(400), replacement: ["b".repeat(500)], accept: false },
  { name: "equal byte rewrite", source: "a".repeat(400), replacement: ["b".repeat(400)], accept: false },
  { name: "fewer characters but more UTF-8 bytes", source: "a".repeat(400), replacement: ["界".repeat(200)], accept: false },
  { name: "block separators count toward text size", source: "a".repeat(400), replacement: Array(401).fill(""), accept: false },
  { name: "real ASCII reduction", source: "a".repeat(400), replacement: ["excerpt"], accept: true },
  { name: "more characters but fewer UTF-8 bytes", source: "界".repeat(400), replacement: ["a".repeat(500)], accept: true },
];
for (const fixture of fixtures) test(fixture.name, () => {
  const messages = [{ role: "toolResult", toolCallId: "fixture", isError: false, details: { exact: true }, content: [{ type: "text", text: fixture.source }] }];
  const original = structuredClone(messages);
  const replacement = fixture.replacement.map(text => ({ type: "text", text }));
  const projected = projectToolResultPrefixes(messages, policy, prefix => prefix.map(m => ({ ...m, content: replacement })));
  assert.deepEqual(messages, original);
  assert.deepEqual(projected[0], { ...messages[0], content: fixture.accept ? replacement : messages[0].content });
  if (!fixture.accept) assert.equal(projected, messages);
});
