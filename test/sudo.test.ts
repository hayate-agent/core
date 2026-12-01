import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { base32Decode, base32Encode, otpauthUri, SudoSessions, SudoStore, SUDO_SESSION_MS, totp } from "../src/sudo.js";

async function home(t: test.TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sudo-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir;
}
const at = (step: number) => step * 30_000 + 1000;

test("TOTP matches the RFC 6238 SHA-1 vectors and base32 round-trips", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(base32Decode(secret).toString(), "12345678901234567890");
  assert.equal(totp(secret, Math.floor(59 / 30)), "287082");
  assert.equal(totp(secret, Math.floor(1111111109 / 30)), "081804");
  assert.equal(totp(secret, Math.floor(2000000000 / 30)), "279037");
  assert.match(otpauthUri(secret, "peter"), /^otpauth:\/\/totp\/Hayate%20Agent%3Apeter\?secret=[A-Z2-7]+&issuer=Hayate%20Agent&algorithm=SHA1&digits=6&period=30$/);
});

test("issue stores a private secret; codes work once, within one step of skew; rotation invalidates old codes", async t => {
  const store = new SudoStore(await home(t), {});
  assert.equal(await store.configured(), false);
  const first = await store.issue();
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  assert.equal(await store.configured(), true);
  const step = 1_000_000;
  assert.ok(await store.verify(totp(first.secret, step), at(step)));
  assert.equal(await store.verify(totp(first.secret, step), at(step)), undefined, "replay rejected");
  assert.equal(await store.verify(totp(first.secret, step - 1), at(step)), undefined, "older step after a newer one rejected");
  assert.ok(await store.verify(totp(first.secret, step + 2), at(step + 1)), "one step clock skew accepted");
  assert.equal(await store.verify(totp(first.secret, step + 5), at(step + 3)), undefined, "two steps ahead rejected");
  assert.equal(await store.verify("12345", at(step)), undefined);
  const second = await store.issue();
  assert.notEqual(second.secret, first.secret);
  assert.equal(await store.verify(totp(first.secret, step + 10), at(step + 10)), undefined, "old enrollment invalid after rotation");
  assert.ok(await store.verify(totp(second.secret, step + 10), at(step + 10)));
  await store.disable();
  assert.equal(await store.configured(), false);
});

test("an unsafe internal secret file is refused; an external (container) secret may be plain base32 and is not rotated here", async t => {
  const dir = await home(t);
  const store = new SudoStore(dir, {});
  await store.issue(); await chmod(store.file, 0o644);
  await assert.rejects(store.read(), /Unsafe sudo secret/);
  assert.equal(await store.configured(), true, "fail closed: an unsafe secret never means 'no superadmin configured'");
  const sessions = new SudoSessions(store);
  assert.deepEqual(await sessions.elevate("k", "@a", "123456"), { ok: false, reason: "invalid" });
  const external = path.join(dir, "mounted-secret");
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  await writeFile(external, `${secret}\n`, { mode: 0o640 });
  const mounted = new SudoStore(dir, { HAYATE_SUDO_TOTP_FILE: external });
  assert.equal(mounted.file, external);
  assert.ok(await mounted.verify(totp(secret, 1_000_000), at(1_000_000)));
  await assert.rejects(mounted.issue(), /managed externally/);
  assert.ok(mounted.protectedPaths.includes(external));
});

test("elevation is per conversation and sender, expires, ends on /sudo off and on rotation, and locks after repeated failures", async t => {
  let now = at(2_000_000);
  const store = new SudoStore(await home(t), {});
  const sessions = new SudoSessions(store, () => now);
  assert.deepEqual(await sessions.elevate("matrix:room", "@k", "123456"), { ok: false, reason: "unconfigured" });
  const secret = await store.issue();
  const step = () => Math.floor(now / 30_000);
  const ok = await sessions.elevate("matrix:room", "@k", totp(secret.secret, step()));
  assert.equal(ok.ok, true);
  assert.ok(await sessions.elevated("matrix:room", "@k"));
  assert.equal(await sessions.elevated("matrix:other", "@k"), 0, "other conversation");
  assert.equal(await sessions.elevated("matrix:room", "@someone"), 0, "other sender");
  now += SUDO_SESSION_MS + 1;
  assert.equal(await sessions.elevated("matrix:room", "@k"), 0, "expired");
  now += 60_000;
  await sessions.elevate("matrix:room", "@k", totp(secret.secret, step()));
  assert.equal(sessions.end("matrix:room", "@k"), true);
  assert.equal(await sessions.elevated("matrix:room", "@k"), 0, "ended");
  now += 60_000;
  await sessions.elevate("matrix:room", "@k", totp(secret.secret, step()));
  await store.issue();
  assert.equal(await sessions.elevated("matrix:room", "@k"), 0, "rotation ends elevation");
  for (let i = 0; i < 4; i++) assert.deepEqual(await sessions.elevate("matrix:room", "@k", "000000"), { ok: false, reason: "invalid" });
  const locked = await sessions.elevate("matrix:room", "@k", "000000");
  assert.equal(locked.ok, false); assert.equal((locked as any).reason, "locked");
  const current = await store.read();
  assert.equal((await sessions.elevate("matrix:room", "@k", totp(current!.secret, step()))).ok, false, "valid code refused while locked");
});

test("local CLI: setup shows QR/secret once confirmed, show and rotate require a current code, no TTY is refused", async t => {
  const { sudoCommand } = await import("../src/sudo-cli.js");
  const dir = await home(t);
  const out: string[] = []; const answers: string[] = [];
  const io = { interactive: true, print: (s: string) => out.push(s), qr: async (s: string) => `QR(${s.slice(0, 20)})`, ask: async () => answers.shift() ?? "" };
  assert.equal(await sudoCommand(["setup"], dir, { ...io, interactive: false }), 2, "no TTY: refused, nothing printed");
  assert.equal(await new SudoStore(dir, {}).configured(), false);
  const store = new SudoStore(dir, {});
  // setup: secret is printed, then confirmed with a real code
  const setup = sudoCommand(["setup", "--account", "karsten"], dir, { ...io, ask: async () => totp((await store.read())!.secret, Math.floor(Date.now() / 30_000)) });
  assert.equal(await setup, 0);
  const secret = (await store.read())!.secret;
  assert.ok(out.some(l => l.includes(`Secret: ${secret}`)) && out.some(l => l.startsWith("QR(otpauth://totp/")));
  assert.equal(await sudoCommand(["setup"], dir, io), 1, "no silent re-issue");
  out.length = 0; answers.push("000000");
  assert.equal(await sudoCommand(["show"], dir, io), 1);
  assert.ok(!out.some(l => l.includes(secret)), "wrong code: secret not shown");
  out.length = 0;
  assert.equal(await sudoCommand(["show"], dir, { ...io, ask: async () => totp(secret, Math.floor(Date.now() / 30_000) + 1) }), 0);
  assert.ok(out.some(l => l.includes(secret)));
  assert.equal(await sudoCommand(["rotate"], dir, { ...io, ask: async () => totp(secret, Math.floor(Date.now() / 30_000) - 1) }), 1, "older step after a newer one is not accepted");
  // wait-free: a fresh step is unavailable within the test, so verify rotate via a new store state
  await new SudoStore(dir, {}).issue();
  assert.notEqual((await store.read())!.secret, secret);
  assert.equal(await sudoCommand(["bogus"], dir, io), 2);
});

test("fail closed for a missing external secret; external secret via symlink (Kubernetes) works; concurrent verification accepts a code once", async t => {
  const dir = await home(t);
  const { symlink, mkdir } = await import("node:fs/promises");
  const missing = new SudoStore(dir, { HAYATE_SUDO_TOTP_FILE: path.join(dir, "not-mounted") });
  assert.equal(await missing.configured(), true, "configured but unmounted: no superadmin fallback");
  assert.equal(await missing.verify("123456"), undefined);
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  await mkdir(path.join(dir, "..data"));
  await writeFile(path.join(dir, "..data", "totp"), secret, { mode: 0o644 });
  await symlink(path.join(dir, "..data", "totp"), path.join(dir, "totp"));
  const mounted = new SudoStore(dir, { HAYATE_SUDO_TOTP_FILE: path.join(dir, "totp") });
  const step = 3_000_000, code = totp(secret, step);
  const [a, b, c] = await Promise.all([mounted.verify(code, at(step)), mounted.verify(code, at(step)), new SudoStore(dir, { HAYATE_SUDO_TOTP_FILE: path.join(dir, "totp") }).verify(code, at(step))]);
  assert.equal([a, b, c].filter(Boolean).length, 1, "exactly one acceptance, also across store instances (processes)");
});

test("the failure lockout survives a restart (new process/session object)", async t => {
  let now = at(4_000_000);
  const store = new SudoStore(await home(t), {});
  const secret = await store.issue();
  const first = new SudoSessions(store, () => now);
  for (let i = 0; i < 4; i++) await first.elevate("k", "@a", "000000");
  const restarted = new SudoSessions(store, () => now);
  assert.equal((await restarted.elevate("k", "@a", "000000") as any).reason, "locked", "fifth failure after restart still locks");
  assert.equal((await new SudoSessions(store, () => now).elevate("k", "@a", totp(secret.secret, Math.floor(now / 30_000)))).ok, false, "still locked after another restart");
  now += 16 * 60_000;
  assert.equal((await new SudoSessions(store, () => now).elevate("k", "@a", totp(secret.secret, Math.floor(now / 30_000)))).ok, true, "lock expires");
});

test("concurrent failures across session objects (processes) are all counted", async t => {
  const now = at(5_000_000);
  const store = new SudoStore(await home(t), {});
  await store.issue();
  await Promise.all(Array.from({ length: 5 }, () => new SudoSessions(store, () => now).elevate("k", "@a", "000000")));
  assert.ok(await new SudoSessions(store, () => now).locked("@a") > 0, "no lost update: five concurrent failures lock");
});

test("replacing an external JSON secret that keeps its generation label still ends elevations", async t => {
  const dir = await home(t);
  const file = path.join(dir, "mounted.json");
  const write = (secret: string) => writeFile(file, JSON.stringify({ version: 1, secret, issuedAt: 0, generation: "a".repeat(32) }), { mode: 0o640 });
  const first = base32Encode(Buffer.from("12345678901234567890"));
  await write(first);
  const now = at(6_000_000);
  const store = new SudoStore(dir, { HAYATE_SUDO_TOTP_FILE: file });
  const sessions = new SudoSessions(store, () => now);
  assert.equal((await sessions.elevate("k", "@a", totp(first, Math.floor(now / 30_000)))).ok, true);
  await write(base32Encode(Buffer.from("abcdefghijabcdefghij")));
  assert.equal(await sessions.elevated("k", "@a"), 0);
});

test("a verifier never deletes another generation's claims; rotation drops old claims", async t => {
  const dir = await home(t);
  const { readdir: ls, writeFile: wf } = await import("node:fs/promises");
  const store = new SudoStore(dir, {});
  const current = await store.issue();
  const step = 7_000_000;
  assert.ok(await store.verify(totp(current.secret, step), at(step)));
  const { secretBinding } = await import("../src/sudo.js");
  const ownClaim = `claim-${secretBinding(current)}-${step}`;
  // A stale verifier of an older generation claims afterwards: must not remove the current claim.
  await wf(path.join(dir, "sudo", `claim-${"b".repeat(32)}-${step + 100}`), "");
  const old = new SudoStore(dir, {}) as any;
  await old.claim("b".repeat(32), step + 200);
  assert.ok((await ls(path.join(dir, "sudo"))).includes(ownClaim), "current-generation claim kept");
  const next = await store.issue();
  const names = await ls(path.join(dir, "sudo"));
  assert.ok(!names.some(n => n.startsWith("claim-") && !n.includes(secretBinding(next))), "rotation drops old generations");
});

test("internal secret replaced with the same generation label ends elevations; a verification spanning a rotation is rejected", async t => {
  const dir = await home(t);
  const { writeFile: wf } = await import("node:fs/promises");
  const store = new SudoStore(dir, {});
  const first = await store.issue();
  const now = at(8_000_000);
  const sessions = new SudoSessions(store, () => now);
  assert.equal((await sessions.elevate("k", "@a", totp(first.secret, Math.floor(now / 30_000)))).ok, true);
  await wf(store.file, JSON.stringify({ ...first, secret: base32Encode(Buffer.from("abcdefghijabcdefghij")) }), { mode: 0o600 });
  assert.equal(await sessions.elevated("k", "@a"), 0, "bound to the secret itself, not its label");
  // Rotation between read and claim: the old code is not accepted.
  const fresh = await store.issue();
  const racing = new SudoStore(dir, {}) as any;
  const originalClaim = racing.claim.bind(racing);
  racing.claim = async (...args: unknown[]) => { const ok = await originalClaim(...args); await store.issue(); return ok; };
  assert.equal(await racing.verify(totp(fresh.secret, 8_000_100), at(8_000_100)), undefined);
});

test("CLI code checks count toward the durable lockout", async t => {
  const { sudoCommand } = await import("../src/sudo-cli.js");
  const dir = await home(t);
  const store = new SudoStore(dir, {});
  await store.issue();
  const out: string[] = [];
  for (let i = 0; i < 5; i++) await sudoCommand(["show"], dir, { interactive: true, ask: async () => "000000", print: x => { out.push(x); }, qr: async () => "" });
  assert.ok(await new SudoSessions(store).locked("cli:local") > 0);
  assert.match(out.at(-1)!, /locked/);
});

test("failures are append-only: many concurrent session objects never lose one; rotation clears them", async t => {
  const now = at(9_000_000);
  const store = new SudoStore(await home(t), {});
  await store.issue();
  await Promise.all(Array.from({ length: 12 }, () => new SudoSessions(store, () => now).elevate("k", "@b", "000000")));
  const { readdir: ls } = await import("node:fs/promises");
  assert.equal((await ls(path.join(store.home, "sudo", "failures"))).length, 12, "every failure recorded");
  assert.ok(await new SudoSessions(store, () => now).locked("@b") > 0);
  await store.issue();
  assert.equal(await new SudoSessions(store, () => now).locked("@b"), 0);
});

test("elevationSync re-reads the secret: rotation ends it synchronously", async t => {
  const store = new SudoStore(await home(t), {});
  const secret = await store.issue();
  const now = at(9_100_000);
  const sessions = new SudoSessions(store, () => now);
  assert.equal((await sessions.elevate("k", "@a", totp(secret.secret, Math.floor(now / 30_000)))).ok, true);
  assert.ok(sessions.elevationSync("k", "@a"));
  await store.issue();
  assert.equal(sessions.elevationSync("k", "@a"), undefined);
});

test("a deleted secret after setup fails closed until setup or disable (enrollment marker)", async t => {
  const dir = await home(t);
  const store = new SudoStore(dir, {});
  await store.issue();
  await rm(store.file, { force: true });
  await rm(path.join(dir, "sudo"), { recursive: true, force: true });
  assert.equal(await store.configured(), true, "missing secret stays configured");
  assert.equal(store.configuredSync(), true);
  assert.equal(await new SudoSessions(store).elevate("k", "@a", "123456").then(r => r.ok), false);
  const { sudoCommand } = await import("../src/sudo-cli.js");
  const out: string[] = [];
  const io = { interactive: true, ask: async () => "000000", print: (x: string) => { out.push(x); }, qr: async () => "" };
  assert.equal(await sudoCommand(["show"], dir, io), 1);
  assert.match(out.at(-1)!, /stay locked/);
  assert.equal(await sudoCommand(["disable"], dir, io), 0);
  assert.equal(await store.configured(), false, "only disable returns to unconfigured");
});

test("an enrollment from before the marker is migrated at startup and then fails closed", async t => {
  const dir = await home(t);
  const store = new SudoStore(dir, {});
  await store.issue();
  await rm(store.enrolledFile, { force: true });
  await store.migrateEnrollment();
  await rm(store.file, { force: true });
  assert.equal(await store.configured(), true, "missing secret after migration stays configured");
});

test("enrollment migration failure is an error (startup does not continue fail-open)", async t => {
  const dir = await home(t);
  const store = new SudoStore(dir, {});
  await store.issue();
  await rm(store.enrolledFile, { force: true });
  if (process.getuid?.() === 0) return; // root ignores directory permissions
  await chmod(dir, 0o500); // marker cannot be written
  try { await assert.rejects(store.migrateEnrollment()); } finally { await chmod(dir, 0o700); }
});

test("the lock lasts 15 minutes from the triggering (fifth) failure, even when the first four are older", async t => {
  const store = new SudoStore(await home(t), {});
  const secret = await store.issue();
  let now = at(10_000_000);
  const sessions = () => new SudoSessions(store, () => now);
  for (let i = 0; i < 4; i++) await sessions().elevate("k", "@c", "000000");
  now += 14 * 60_000;
  assert.equal((await sessions().elevate("k", "@c", "000000") as any).reason, "locked");
  const triggered = now;
  now = triggered + 2 * 60_000;
  assert.ok(await sessions().locked("@c") >= triggered + 15 * 60_000 - 1, "still locked two minutes later");
  assert.equal((await sessions().elevate("k", "@c", totp(secret.secret, Math.floor(now / 30_000)))).ok, false);
  now = triggered + 15 * 60_000 + 1;
  assert.equal(await sessions().locked("@c"), 0, "lock ends 15 minutes after the trigger");
});
