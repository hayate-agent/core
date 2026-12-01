import { createInterface } from "node:readline/promises";
import { createRequire } from "node:module";
import { otpauthUri, SudoSessions, SudoStore } from "./sudo.js";

const USAGE = "Usage (local terminal only): hayate-agent sudo setup|show|rotate|disable [--home <dir>] [--account <name>]";

type Io = { interactive: boolean; ask: (question: string) => Promise<string>; print: (text: string) => void; qr: (text: string) => Promise<string> };

/** Terminal QR rendering (Apache-2.0 qrcode-terminal; no network). */
async function terminalQr(text: string): Promise<string> {
  const qr = createRequire(import.meta.url)("qrcode-terminal") as { generate(text: string, opts: { small: boolean }, cb: (out: string) => void): void };
  return new Promise(resolve => qr.generate(text, { small: true }, resolve));
}

/** Local management of the optional superadmin TOTP secret. Never reachable from messaging gateways. */
export async function sudoCommand(args: string[], home: string, io?: Partial<Io>): Promise<number> {
  const terminal: Io = {
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    ask: async question => { const rl = createInterface({ input: process.stdin, output: process.stdout }); try { return (await rl.question(question)).trim(); } finally { rl.close(); } },
    print: text => console.log(text),
    qr: terminalQr,
    ...io,
  };
  const [action, ...rest] = args;
  let account = "operator";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--account" && rest[i + 1] && /^[\w.@-]{1,64}$/.test(rest[i + 1]!)) account = rest[++i]!;
    else { terminal.print(USAGE); return 2; }
  }
  if (!["setup", "show", "rotate", "disable"].includes(action ?? "")) { terminal.print(USAGE); return 2; }
  // The secret is shown only to a person at a local terminal (also `kubectl exec -it`), never to pipes or logs.
  if (!terminal.interactive) { terminal.print("⛔ hayate-agent sudo needs an interactive local terminal."); return 2; }
  const store = new SudoStore(home);
  const existing = await store.read();
  const confirmCode = async (): Promise<boolean> => {
    const code = await terminal.ask("Current 6-digit code from your authenticator: ");
    // Same durable five-failure lockout as /sudo (one shared local CLI actor).
    const checked = await new SudoSessions(store).check("cli:local", code);
    if (checked.ok) return true;
    terminal.print(checked.reason === "locked" ? "⛔ Too many invalid codes; locked for 15 minutes." : "⛔ Code invalid or already used."); return false;
  };
  const show = async (secret: string) => {
    const uri = otpauthUri(secret, account);
    terminal.print(await terminal.qr(uri));
    terminal.print(`Secret: ${secret}\nURI:    ${uri}\nScan the QR code or enter the secret in your authenticator app. Then use /sudo <code> in any operator chat.`);
  };
  if (!existing && await store.broken()) {
    // Fail closed until a person at the local terminal recovers: setup issues a new secret, disable removes it.
    if (action === "setup") terminal.print("⚠️ The superadmin secret is missing although superadmin mode is set up; core functions stay locked. Issuing a new secret.");
    else if (action === "disable") { await store.disable(); terminal.print("Superadmin mode disabled. Every admin holds superadmin authority again."); return 0; }
    else { terminal.print("⛔ The superadmin secret is missing although superadmin mode is set up; core functions stay locked. Run 'hayate-agent sudo setup' to issue a new secret or 'hayate-agent sudo disable'."); return 1; }
  }
  if (action === "setup") {
    if (existing) { terminal.print("Superadmin mode is already set up. Use 'show' to display it again or 'rotate' to issue a new secret."); return 1; }
    const issued = await store.issue();
    await show(issued.secret);
    if (!await confirmCode()) { terminal.print("Setup kept; verify your authenticator and run 'hayate-agent sudo show' to display the secret again."); return 1; }
    terminal.print("✅ Superadmin mode is set up. Core functions now require /sudo <code>.");
    return 0;
  }
  if (!existing) { terminal.print("Superadmin mode is not set up: hayate-agent sudo setup"); return 1; }
  if (action === "show") {
    if (!await confirmCode()) return 1;
    await show(existing.secret); return 0;
  }
  if (store.external) { terminal.print("The secret is managed externally (HAYATE_SUDO_TOTP_FILE). Change or remove it there."); return 1; }
  if (!await confirmCode()) return 1;
  if (action === "rotate") {
    const issued = await store.issue();
    terminal.print("🔁 New secret issued. Old authenticator entries and all active /sudo sessions are invalid now.");
    await show(issued.secret); return 0;
  }
  await store.disable();
  terminal.print("Superadmin mode disabled. Every admin holds superadmin authority again.");
  return 0;
}
