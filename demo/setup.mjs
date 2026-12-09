// DEMO ONLY. Make everything the touchfill demo needs, in its own folder (default ~/.touchfill-demo),
// apart from any real touchfill setup:
//   vault.kdbx + vault.keyx   a throwaway KeePassXC database (key file, no password) holding one login
//   site.json                 the demo site's account: the email and a scrypt hash of the password
//   broker/config.json        a touchfill config that reads that database (TOUCHFILL_HOME=<home>/broker)
// The password is random, goes into keepassxc-cli on stdin, and is never printed or written anywhere
// else. Needs keepassxc-cli (KeePassXC 2.7 or later).
//
//   node demo/setup.mjs [--home ~/.touchfill-demo] [--force]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { demoHome, hashPassword, DEMO_PORT } from "./site.mjs";

export const DEMO_EMAIL = "ada.frost@workshop.test";
export const DEMO_TITLE = "North Pole Workshop (demo)";

export function findKeepassxcCli() {
  const tries = [process.env.KEEPASSXC_CLI, "keepassxc-cli", "/Applications/KeePassXC.app/Contents/MacOS/keepassxc-cli"].filter(Boolean);
  for (const bin of tries) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return bin;
  }
  return null;
}

/** Build the demo folder. `password` is for tests, which plant a canary; normally it's random. */
export function setupDemo({ home, force = false, port = DEMO_PORT, password = null } = {}) {
  const dir = demoHome(home);
  const bin = findKeepassxcCli();
  if (!bin) throw new Error("keepassxc-cli not found. Install KeePassXC (macOS: brew install --cask keepassxc) and try again.");
  if (existsSync(join(dir, "vault.kdbx"))) {
    if (!force) throw new Error(`${dir} already has a demo vault. Run with --force to make a new one.`);
    for (const f of ["vault.kdbx", "vault.keyx", "site.json"]) rmSync(join(dir, f), { force: true });
  }
  mkdirSync(join(dir, "broker"), { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const db = join(dir, "vault.kdbx");
  const keyFile = join(dir, "vault.keyx");
  let pw = password || randomBytes(18).toString("base64url");
  try {
    let r = spawnSync(bin, ["db-create", "-q", "--set-key-file", keyFile, db], { encoding: "utf8", input: "" });
    if (r.status !== 0) throw new Error(`keepassxc-cli db-create failed: ${(r.stderr || "").trim().slice(0, 160)}`);
    r = spawnSync(bin, ["add", "-q", "-k", keyFile, "--no-password", "-u", DEMO_EMAIL, "--url", `http://127.0.0.1:${port}`, "-p", db, DEMO_TITLE], {
      encoding: "utf8", input: `${pw}\n${pw}\n`,
    });
    if (r.status !== 0) throw new Error("keepassxc-cli add failed");
    const salt = randomBytes(16).toString("hex");
    writeFileSync(join(dir, "site.json"), JSON.stringify({ email: DEMO_EMAIL, salt, hash: hashPassword(pw, salt) }, null, 2) + "\n", { mode: 0o600 });
  } finally {
    pw = null;
  }
  const config = { adapters: [{ type: "keepassxc", name: "keepassxc", bin, database: db, keyFile }] };
  writeFileSync(join(dir, "broker", "config.json"), JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return { dir, db, keyFile, brokerHome: join(dir, "broker"), email: DEMO_EMAIL, title: DEMO_TITLE };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  try {
    const r = setupDemo({ home: arg("--home"), force: process.argv.includes("--force") });
    console.log(`Demo ready in ${r.dir}`);
    console.log(`  KeePassXC vault: ${r.db} (one login, "${r.title}", user ${r.email}; its password is random and never shown)`);
    console.log(`  touchfill config: ${r.brokerHome}/config.json`);
    console.log("Next: node demo/run.mjs");
  } catch (e) {
    console.error(`demo setup: ${e.message}`);
    process.exit(1);
  }
}
