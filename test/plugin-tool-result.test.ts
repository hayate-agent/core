import test from "node:test";
import assert from "node:assert/strict";
import { normalizePluginToolResult, PLUGIN_TOOL_IMAGE_MAX_BASE64_CHARS } from "../src/plugin-tool-result.js";

const PNG = "iVBORw0KGgo=";

test("string return stays a single text part", () => {
  assert.deepEqual(normalizePluginToolResult("hello"), [{ type: "text", text: "hello" }]);
  assert.deepEqual(normalizePluginToolResult(""), [{ type: "text", text: "" }]);
});

test("text and image parts are passed through in order as fresh plain objects", () => {
  const input = { content: [{ type: "text", text: "shot" }, { type: "image", data: PNG, mimeType: "image/png" }] };
  const out = normalizePluginToolResult(input);
  assert.deepEqual(out, [{ type: "text", text: "shot" }, { type: "image", data: PNG, mimeType: "image/png" }]);
  assert.notEqual(out[1], input.content[1]);
});

test("invalid results and parts are rejected", () => {
  const bad: unknown[] = [
    undefined, null, 5, [], {}, { content: [] }, { content: "x" }, { content: [{ type: "text", text: "a" }], extra: 1 },
    { content: Array.from({ length: 17 }, () => ({ type: "text", text: "a" })) },
    { content: [null] }, { content: ["x"] }, { content: [{ type: "text" }] }, { content: [{ type: "text", text: 1 }] },
    { content: [{ type: "text", text: "a", x: 1 }] }, { content: [{ type: "audio", data: PNG }] },
    { content: [{ type: "image", data: PNG }] }, { content: [{ type: "image", mimeType: "image/png" }] },
    { content: [{ type: "image", data: PNG, mimeType: "image/svg+xml" }] },
    { content: [{ type: "image", data: PNG, mimeType: "text/html" }] },
    { content: [{ type: "image", data: "data:image/png;base64," + PNG, mimeType: "image/png" }] },
    { content: [{ type: "image", data: "not base64!", mimeType: "image/png" }] },
    { content: [{ type: "image", data: "abc", mimeType: "image/png" }] },
    { content: [{ type: "image", data: "", mimeType: "image/png" }] },
    { content: [{ type: "image", data: PNG, mimeType: "image/png", url: "http://x" }] },
    { content: [{ type: "image", data: "A".repeat(PLUGIN_TOOL_IMAGE_MAX_BASE64_CHARS + 4), mimeType: "image/png" }] },
  ];
  for (const value of bad) assert.throws(() => normalizePluginToolResult(value), undefined, JSON.stringify(value)?.slice(0, 80));
});
