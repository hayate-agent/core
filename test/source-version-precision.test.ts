import { test } from "node:test";
import assert from "node:assert/strict";
import { sourceVersion } from "../src/source-version.js";

const revision = "a".repeat(40), ancestor = "b".repeat(40);
const cases = [
  ["major precision", ["9007199254740992.0.0", "9007199254740993.0.0"], "9007199254740993.0.0"],
  ["major reverse", ["9007199254740993.0.0", "9007199254740992.0.0"], "9007199254740993.0.0"],
  ["minor precision", ["1.9007199254740992.0", "1.9007199254740993.0"], "1.9007199254740993.0"],
  ["patch precision", ["1.0.9007199254740992", "1.0.9007199254740993"], "1.0.9007199254740993"],
  ["unbounded component", [`${"9".repeat(310)}.0.0`, `${"1" + "0".repeat(311)}.0.0`], `${"1" + "0".repeat(311)}.0.0`],
  ["ordinary precedence", ["2.99.99", "10.0.0", "9.999.999"], "10.0.0"],
  ["patch precedence", ["1.2.10", "1.3.0", "1.2.99"], "1.3.0"],
] as const;
for (const [name, versions, expected] of cases) test(name, () => {
  const tags = versions.map(v => `${revision} refs/tags/v${v}`).join("\n");
  assert.equal(sourceVersion(revision, tags, ""), expected);
});
test("exact ancestor ordering retains development suffix", () => {
  const tags = ["9007199254740992.0.0", "9007199254740993.0.0"].map(v => `${ancestor} refs/tags/v${v}`).join("\n");
  assert.equal(sourceVersion(revision, tags, ancestor), `9007199254740993.0.0+dev.${revision.slice(0, 12)}`);
});
