import assert from "node:assert/strict";
import { test } from "node:test";
import { readSoftwareVersions, formatSoftwareVersions } from "../src/component-versions.js";

const revision = "a".repeat(40);
const webPackage = { version: "1.2.3", revision: "b".repeat(40) };
for (const [name, coreRevision, sourceRevision, accepted] of [
  ["both absent", undefined, undefined, false],
  ["both null", null, null, false],
  ["empty", "", "", false],
  ["malformed", "not-a-commit", "not-a-commit", false],
  ["core absent", undefined, revision, false],
  ["source absent", revision, undefined, false],
  ["mismatch", revision, "c".repeat(40), false],
  ["exact valid", revision, revision, true],
] as const) {
  test(`installed Web provenance binding: ${name}`, () => {
    const info = readSoftwareVersions({ version: "1.0.0", revision: coreRevision as string | undefined }, relative => {
      if (relative === "dist/source-build-info.json") return { revision: sourceRevision, webPackage };
      throw Error("ENOENT");
    });
    assert.deepEqual(info.components?.webPackage, accepted ? webPackage : undefined);
    assert.equal(formatSoftwareVersions(info).includes("Web dashboard"), accepted);
    if (accepted) assert.match(formatSoftwareVersions(info), /runtime not confirmed/);
  });
}
