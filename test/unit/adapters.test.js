import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ProtonPassAdapter, BitwardenAdapter, KeePassXCAdapter, createAdapters } from "../../src/adapters/index.js";
import { tempHome, rmrf, canary, assertNoLeak, readTree } from "../helpers/util.js";
import { keepassxcCli, makeKdbx } from "../helpers/kdbx.js";

const stub = (name) => fileURLToPath(new URL(`../helpers/${name}`, import.meta.url));

function stubVault(home, items) {
  const vault = join(home, "vault.json");
  const log = join(home, "calls.jsonl");
  writeFileSync(vault, JSON.stringify({ items }));
  process.env.STUB_VAULT = vault;
  process.env.STUB_LOG = log;
  return { log: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

test("Proton Pass: finds logins by title, keeps no secret in its index, never puts one in argv", async () => {
  const home = tempHome();
  const pw = canary("PROTON");
  try {
    const calls = stubVault(home, [
      { id: "AAAA1111", title: "GitHub", username: "carl@example.com", password: pw, urls: ["https://github.com"], totp: "123456" },
      { id: "BBBB2222", title: "Bank of Somewhere", username: "carl", password: canary("BANK"), urls: ["https://bank.example"] },
    ]);
    const a = new ProtonPassAdapter({ command: [process.execPath, stub("stub-pass-cli.js")], vault: "Personal", sessionDir: join(home, "proton"), home });
    assert.equal((await a.status()).ok, true);
    const found = await a.search("github.com");
    assert.deepEqual(found, [{ id: "AAAA1111", title: "GitHub", username: "carl@example.com", urls: ["https://github.com"], hasTotp: true }]);
    assertNoLeak(JSON.stringify(found), [pw], "search results");
    for (const f of readTree(home).filter((f) => !f.path.endsWith("vault.json"))) assertNoLeak(f.text, [pw], f.path);
    const s = await a.getSecret("AAAA1111", { reason: "blindfill: test" });
    assert.equal(s.password, pw);
    assert.equal(s.totp, "123456");
    const log = calls.log();
    assertNoLeak(JSON.stringify(log.map((c) => c.argv)), [pw], "pass-cli arguments");
    assert.ok(log.filter((c) => c.argv[1] === "view").every((c) => /^blindfill: /.test(c.reason)), "every read carries a reason");
    assert.ok(log.every((c) => c.sessionDir === join(home, "proton")), "its own session folder");
    // A second search within a minute is served from memory and the index: no new pass-cli call at all.
    const before = log.length;
    assert.deepEqual(await a.search("github.com"), found);
    assert.equal(calls.log().length, before);
  } finally {
    rmrf(home);
  }
});

test("Proton Pass: a failing pass-cli is reported, not swallowed", async () => {
  const home = tempHome();
  try {
    stubVault(home, []);
    const a = new ProtonPassAdapter({ command: [process.execPath, stub("stub-pass-cli.js"), "--broken"], home });
    await assert.rejects(a.search("github.com"), /item list failed|not JSON/);
    const missing = new ProtonPassAdapter({ bin: join(home, "no-such-pass-cli"), home });
    await assert.rejects(missing.search("github.com"), /failed/);
    await assert.rejects(new ProtonPassAdapter({ home }).getSecret("bad id; rm -rf /"), /bad Proton Pass item id/);
  } finally {
    rmrf(home);
  }
});

test("Bitwarden: search drops the passwords bw returns; fills read them by id", async () => {
  const home = tempHome();
  const pw = canary("BW");
  try {
    const calls = stubVault(home, [{ id: "1b2c3d4e-0000-4000-8000-000000000001", title: "GitHub", username: "carl@example.com", password: pw, urls: ["https://github.com/login"], totp: "654321" }]);
    const sessionScript = join(home, "session.js");
    writeFileSync(sessionScript, "process.stdout.write('test-session-key')");
    const a = new BitwardenAdapter({ command: [process.execPath, stub("stub-bw.js")], sessionCommand: [process.execPath, sessionScript] });
    assert.equal((await a.status()).ok, true);
    const found = await a.search("github.com");
    assert.equal(found.length, 1);
    assertNoLeak(JSON.stringify(found), [pw], "search results");
    const s = await a.getSecret(found[0].id);
    assert.equal(s.password, pw);
    assert.equal(s.totp, "654321");
    const log = calls.log();
    assert.ok(log.every((c) => c.hasSession && c.noInteraction === "true"));
    assertNoLeak(JSON.stringify(log), [pw, "test-session-key"], "bw arguments");
  } finally {
    rmrf(home);
  }
});

test("KeePassXC: a real database, unlocked by key file, passwords only through stdout", { skip: !keepassxcCli() && "keepassxc-cli not installed" }, async () => {
  const home = tempHome();
  const pw = canary("KPX");
  try {
    const { bin, db, keyFile } = makeKdbx(home, [
      { title: "Local test site", username: "tester@example.com", password: pw, url: "http://127.0.0.1:4555" },
      { title: "Other", username: "x", password: canary("OTHER"), url: "https://other.example" },
    ]);
    const a = new KeePassXCAdapter({ bin, database: db, keyFile });
    assert.equal((await a.status()).ok, true);
    const found = await a.search("127.0.0.1");
    assert.equal(found.length, 1);
    assert.equal(found[0].username, "tester@example.com");
    assert.deepEqual(found[0].urls, ["http://127.0.0.1:4555"]);
    assertNoLeak(JSON.stringify(found), [pw], "search results");
    const s = await a.getSecret(found[0].id);
    assert.equal(s.password, pw);
    assert.equal(s.username, "tester@example.com");
  } finally {
    rmrf(home);
  }
});

test("config builds adapters and rejects unknown ones", () => {
  const home = tempHome();
  try {
    const list = createAdapters({ home, adapters: [{ type: "proton" }, { type: "bitwarden" }, { type: "keepassxc", database: "x.kdbx" }] });
    assert.deepEqual(list.map((a) => a.name), ["proton", "bitwarden", "keepassxc"]);
    assert.throws(() => createAdapters({ home, adapters: [{ type: "lastpass" }] }), /unknown adapter/);
    assert.throws(() => createAdapters({ home, adapters: [{ type: "proton" }, { type: "proton" }] }), /two adapters/);
  } finally {
    rmrf(home);
  }
});

test("a leading ~ in a path setting means the home folder", async () => {
  const { loadConfig } = await import("../../src/config.js");
  const { homedir } = await import("node:os");
  const home = tempHome();
  try {
    writeFileSync(join(home, "config.json"), JSON.stringify({ adapters: [
      { type: "proton", sessionDir: "~/.blindfill/proton" },
      { type: "keepassxc", database: "~/vault.kdbx", keyFile: "/abs/key.keyx" },
    ] }));
    const cfg = loadConfig(home);
    assert.equal(cfg.adapters[0].sessionDir, join(homedir(), ".blindfill/proton"));
    assert.equal(cfg.adapters[1].database, join(homedir(), "vault.kdbx"));
    assert.equal(cfg.adapters[1].keyFile, "/abs/key.keyx", "absolute paths stay as they are");
    const [proton] = createAdapters(cfg);
    assert.equal(proton.env.PROTON_PASS_SESSION_DIR, join(homedir(), ".blindfill/proton"));
  } finally {
    rmrf(home);
  }
});
