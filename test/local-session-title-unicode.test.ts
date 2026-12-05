import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { LocalSessions } from "../src/local-sessions.js";

const fixtures = [
  { name: "ASCII", text: "a".repeat(100), expected: "a".repeat(90) },
  { name: "BMP", text: "明".repeat(100), expected: "明".repeat(90) },
  { name: "emoji split", text: "a".repeat(89) + "😀suffix", expected: "a".repeat(89) },
  { name: "supplementary letter split", text: "a".repeat(89) + "𐐀suffix", expected: "a".repeat(89) },
  { name: "supplementary CJK split", text: "a".repeat(89) + "𠀀suffix", expected: "a".repeat(89) },
  { name: "pair fits", text: "a".repeat(88) + "😀suffix", expected: "a".repeat(88) + "😀" },
  { name: "short emoji", text: "😀", expected: "😀" },
  { name: "whitespace normalization", text: "hello\n\tworld", expected: "hello world" },
];
for (const fixture of fixtures) test(`automatic title: ${fixture.name}`, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "title-"));
  const sessions = await LocalSessions.open(home, home);
  try {
    const row = await sessions.create();
    const directory = path.join(home, "sessions", row.key);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "history.jsonl"), JSON.stringify({ id: "one", message: { role: "user", content: fixture.text } }) + "\n");
    const [listed] = await sessions.list();
    assert.equal(listed!.title, fixture.expected);
    assert.ok(listed!.title.length <= 90);
    assert.equal(listed!.title.isWellFormed(), true);
    assert.deepEqual(await sessions.history(row), [`You: ${fixture.text}`]);
    await sessions.rename("Explicit 😀 title");
    assert.equal((await sessions.list())[0]!.title, "Explicit 😀 title");
  } finally { await sessions.release(); await rm(home, { recursive: true, force: true }); }
});
