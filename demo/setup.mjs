// DEMO ONLY. Make everything the touchfill demo needs, in its own folder (default ~/.touchfill-demo).
//
// Proton Pass (the default since 2026-12-09) uses your real touchfill broker and its Proton Pass agent
// (set up with `touchfill setup proton`) and puts one demo login into the vault that agent reads:
//   in Proton Pass            "North Pole Workshop (demo, 127.0.0.1)", user ada.frost@workshop.test, for
//                             http://127.0.0.1:4600, made once in your own pass-cli session. If it is
//                             already there, setup reuses it and never edits or deletes it.
//   site.json                 the demo site's account: the email and a scrypt hash of the password
//   vault.kdbx + vault.keyx   a KeePassXC backup holding the same login, when keepassxc-cli is installed
//                             (node demo/run.mjs --backup adds it to your broker for the length of the run)
//   demo.json                 which backend the demo uses and where its broker lives
//
// KeePassXC (--backend keepassxc) is the original, self-contained demo: a throwaway KeePassXC database
// and a separate broker config in <home>/broker, apart from any real touchfill setup.
//
// The password is random, goes to pass-cli and keepassxc-cli on stdin, and is never printed or written
// anywhere else (pass-cli's only way to change a password is a command-line argument, so setup never
// changes one).
//
//   node demo/setup.mjs [--backend proton|keepassxc] [--vault "<Proton vault>"] [--home ~/.touchfill-demo] [--force]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { demoHome, hashPassword, DEMO_PORT } from "./site.mjs";
import { touchfillHome } from "../src/config.js";

export const DEMO_EMAIL = "ada.frost@workshop.test";
// The title names the address: touchfill finds Proton Pass logins by title (pass-cli lists only titles).
export const DEMO_TITLE = "North Pole Workshop (demo, 127.0.0.1)";
export const BACKUP_TITLE = "North Pole Workshop (demo, KeePassXC)";
export const BACKUP_ADAPTER = "keepassxc-demo";

export function findKeepassxcCli() {
  const tries = [process.env.KEEPASSXC_CLI, "keepassxc-cli", "/Applications/KeePassXC.app/Contents/MacOS/keepassxc-cli"].filter(Boolean);
  for (const bin of tries) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return bin;
  }
  return null;
}

const errLine = (r) => String(r.stderr || r.stdout || (r.error && r.error.message) || "").trim().split("\n").filter(Boolean).pop()?.slice(0, 200) || `exit ${r.status}`;

/** A KeePassXC database (key file, no password) holding one login. `pw` goes in on stdin. */
function makeKdbx({ dir, bin, pw, title, port }) {
  const db = join(dir, "vault.kdbx");
  const keyFile = join(dir, "vault.keyx");
  for (const f of [db, keyFile]) rmSync(f, { force: true });
  let r = spawnSync(bin, ["db-create", "-q", "--set-key-file", keyFile, db], { encoding: "utf8", input: "" });
  if (r.status !== 0) throw new Error(`keepassxc-cli db-create failed: ${errLine(r)}`);
  r = spawnSync(bin, ["add", "-q", "-k", keyFile, "--no-password", "-u", DEMO_EMAIL, "--url", `http://127.0.0.1:${port}`, "-p", db, title], {
    encoding: "utf8", input: `${pw}\n${pw}\n`,
  });
  if (r.status !== 0) throw new Error("keepassxc-cli add failed");
  return { db, keyFile };
}

function writeSite(dir, pw) {
  const salt = randomBytes(16).toString("hex");
  writeFileSync(join(dir, "site.json"), JSON.stringify({ email: DEMO_EMAIL, salt, hash: hashPassword(pw, salt) }, null, 2) + "\n", { mode: 0o600 });
}

/** The Proton Pass adapter of the touchfill broker in `brokerHome`, or a plain reason there is none. */
export function protonAdapterOf(brokerHome) {
  const path = join(brokerHome, "config.json");
  let cfg;
  try { cfg = JSON.parse(readFileSync(path, "utf8")); } catch (e) {
    throw new Error(`cannot read ${path} (${e.code || e.message}). Set touchfill up for Proton Pass first: touchfill setup proton`);
  }
  const a = Array.isArray(cfg?.adapters) ? cfg.adapters.find((x) => x && x.type === "proton") : null;
  if (!a) throw new Error(`${path} has no Proton Pass adapter. Set it up first: touchfill setup proton`);
  return a;
}

/**
 * Find the demo login in Proton Pass, or make it. Runs in your own pass-cli session (the one
 * `pass-cli login` made), never the agent's: an agent can read a vault but not add to it.
 * Returns the password (in memory only) and whether the login was made now.
 */
function protonLogin({ cmd, vault, port, password }) {
  const env = { ...process.env, PROTON_PASS_NO_UPDATE_CHECK: "1" };
  delete env.PROTON_PASS_SESSION_DIR;
  delete env.PROTON_PASS_PERSONAL_ACCESS_TOKEN;
  const pass = (args, input) => spawnSync(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", env, input, timeout: 90_000, maxBuffer: 32 << 20 });

  let r = pass(["item", "list", vault, "--filter-type", "login", "--output", "json"]);
  if (r.status !== 0) throw new Error(`pass-cli could not list the vault "${vault}": ${errLine(r)}. Is pass-cli logged in (pass-cli login)?`);
  let items;
  try { items = JSON.parse(r.stdout).items || []; } catch { throw new Error("pass-cli item list printed something that is not JSON"); }
  const mine = items.filter((i) => i && i.title === DEMO_TITLE && (i.state || "Active") === "Active");
  if (mine.length > 1) throw new Error(`the vault "${vault}" has ${mine.length} logins called "${DEMO_TITLE}". Keep one (in the Proton Pass app) and run setup again.`);

  if (mine.length === 1) {
    r = pass(["item", "view", "--vault-name", vault, `--item-id=${mine[0].id}`, "--output", "json"]);
    if (r.status !== 0) throw new Error(`pass-cli could not read the demo login: ${errLine(r)}`);
    let pw;
    try { pw = JSON.parse(r.stdout).item.content.content.Login.password; } catch { pw = null; }
    r = null;
    if (typeof pw !== "string" || !pw) throw new Error(`the demo login "${DEMO_TITLE}" in Proton Pass has no password. Delete it in the Proton Pass app and run setup again.`);
    return { pw, made: false };
  }

  const pw = password || randomBytes(18).toString("base64url");
  const template = JSON.stringify({ title: DEMO_TITLE, username: DEMO_EMAIL, email: null, password: pw, totp_uri: null, urls: [`http://127.0.0.1:${port}`], extra_fields: [] });
  r = pass(["item", "create", "login", "--vault-name", vault, "--from-template", "-"], template);
  if (r.status !== 0) throw new Error(`pass-cli could not make the demo login in "${vault}": ${errLine(r)}`);
  return { pw, made: true };
}

/**
 * Build the demo folder. `password` is for tests, which plant a canary; normally it's random.
 * `brokerHome` (Proton Pass only) is the touchfill broker the demo uses, by default your real one.
 */
export function setupDemo({ home, force = false, port = DEMO_PORT, password = null, backend = "proton", vault = null, brokerHome = null } = {}) {
  if (!["proton", "keepassxc"].includes(backend)) throw new Error(`unknown backend ${JSON.stringify(backend)} (proton or keepassxc)`);
  const dir = demoHome(home);
  if (existsSync(join(dir, "site.json")) || existsSync(join(dir, "vault.kdbx"))) {
    if (!force) throw new Error(`${dir} already has a demo. Run with --force to set it up again.`);
    for (const f of ["vault.kdbx", "vault.keyx", "site.json", "demo.json", "backup-adapter.json"]) rmSync(join(dir, f), { force: true });
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const kpx = findKeepassxcCli();

  if (backend === "keepassxc") {
    if (!kpx) throw new Error("keepassxc-cli not found. Install KeePassXC (macOS: brew install --cask keepassxc) and try again.");
    mkdirSync(join(dir, "broker"), { recursive: true, mode: 0o700 });
    let pw = password || randomBytes(18).toString("base64url");
    let made;
    try {
      made = makeKdbx({ dir, bin: kpx, pw, title: DEMO_TITLE, port });
      writeSite(dir, pw);
    } finally {
      pw = null;
    }
    const config = { adapters: [{ type: "keepassxc", name: "keepassxc", bin: kpx, database: made.db, keyFile: made.keyFile }] };
    writeFileSync(join(dir, "broker", "config.json"), JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    const demo = { backend, brokerHome: join(dir, "broker"), port };
    writeFileSync(join(dir, "demo.json"), JSON.stringify(demo, null, 2) + "\n", { mode: 0o600 });
    return { dir, backend, ...made, brokerHome: demo.brokerHome, email: DEMO_EMAIL, title: DEMO_TITLE };
  }

  const bHome = brokerHome || touchfillHome();
  const a = protonAdapterOf(bHome);
  const v = vault || a.vault || "Personal";
  const cmd = Array.isArray(a.command) && a.command.length ? a.command.map(String) : [String(a.bin || "pass-cli")];
  let got = protonLogin({ cmd, vault: v, port, password });
  let backup = null;
  try {
    writeSite(dir, got.pw);
    if (kpx) {
      const k = makeKdbx({ dir, bin: kpx, pw: got.pw, title: BACKUP_TITLE, port });
      backup = { type: "keepassxc", name: BACKUP_ADAPTER, bin: kpx, database: k.db, keyFile: k.keyFile };
      writeFileSync(join(dir, "backup-adapter.json"), JSON.stringify(backup, null, 2) + "\n", { mode: 0o600 });
    }
  } finally {
    got.pw = null;
  }
  const demo = { backend, brokerHome: bHome, vault: v, port };
  writeFileSync(join(dir, "demo.json"), JSON.stringify(demo, null, 2) + "\n", { mode: 0o600 });
  return { dir, backend, brokerHome: bHome, vault: v, made: got.made, backup: !!backup, email: DEMO_EMAIL, title: DEMO_TITLE };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  try {
    const r = setupDemo({ home: arg("--home"), force: process.argv.includes("--force"), backend: arg("--backend") || "proton", vault: arg("--vault") });
    console.log(`Demo ready in ${r.dir}`);
    if (r.backend === "proton") {
      console.log(`  Proton Pass: ${r.made ? "made" : "found and reused"} the login "${r.title}" (user ${r.email}) in the vault "${r.vault}"; its password is random and never shown`);
      console.log(`  Broker: your touchfill broker in ${r.brokerHome}`);
      console.log(r.backup ? "  KeePassXC backup: ready (node demo/run.mjs --backup uses it)" : "  KeePassXC backup: not made (keepassxc-cli is not installed)");
    } else {
      console.log(`  KeePassXC vault: ${r.db} (one login, "${r.title}", user ${r.email}; its password is random and never shown)`);
      console.log(`  touchfill config: ${r.brokerHome}/config.json`);
    }
    console.log("Next: node demo/run.mjs");
  } catch (e) {
    console.error(`demo setup: ${e.message}`);
    process.exit(1);
  }
}
