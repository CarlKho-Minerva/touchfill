import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ProtonPassAdapter, BitwardenAdapter, KeePassXCAdapter, OnePasswordAdapter, createAdapters } from "../../src/adapters/index.js";
import { mainLabel } from "../../src/adapters/proton.js";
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
    const s = await a.getSecret("AAAA1111", { reason: "touchfill: test" });
    assert.equal(s.password, pw);
    assert.equal(s.totp, "123456");
    const log = calls.log();
    assertNoLeak(JSON.stringify(log.map((c) => c.argv)), [pw], "pass-cli arguments");
    assert.ok(log.filter((c) => c.argv[1] === "view").every((c) => /^touchfill: /.test(c.reason)), "every read carries a reason");
    assert.ok(log.every((c) => c.sessionDir === join(home, "proton")), "its own session folder");
    // A second search within a minute is served from memory and the index: no new pass-cli call at all.
    const before = log.length;
    assert.deepEqual(await a.search("github.com"), found);
    assert.equal(calls.log().length, before);
  } finally {
    rmrf(home);
  }
});

test("Proton Pass: an address like 127.0.0.1 opens only logins whose title names it", async () => {
  const home = tempHome();
  try {
    const calls = stubVault(home, [
      { id: "CONF2027", title: "CMBBE2027 ConfTool", username: "carl", password: canary("CONF"), urls: ["https://www.conftool.com/"] },
      { id: "RIDE2101", title: "Paratransit (rider 210126)", username: "210126", password: canary("RIDE"), urls: ["https://example.org/"] },
      { id: "DEMO0001", title: "North Pole Workshop (demo, 127.0.0.1)", username: "ada@workshop.test", password: canary("DEMO"), urls: ["http://127.0.0.1:4600"] },
    ]);
    const a = new ProtonPassAdapter({ command: [process.execPath, stub("stub-pass-cli.js")], vault: "Personal", home });
    const found = await a.search("127.0.0.1");
    assert.deepEqual(found.map((f) => f.id), ["DEMO0001"]);
    const viewed = calls.log().filter((c) => c.argv[1] === "view").map((c) => c.argv.find((x) => x.startsWith("--item-id=")));
    assert.deepEqual(viewed, ["--item-id=DEMO0001"], "no other login was opened");
  } finally {
    rmrf(home);
  }
});

test("Proton Pass: a login pass-cli cannot open is reported, not quietly left out", async () => {
  const home = tempHome();
  try {
    stubVault(home, [
      { id: "AAAA1111", title: "GitHub", username: "a", password: canary("A"), urls: ["https://github.com"] },
      { id: "BBBB2222", title: "GitHub work", username: "b", password: canary("B"), urls: ["https://github.com"] },
    ]);
    process.env.STUB_FAIL_VIEW_ITEM = "BBBB2222";
    const a = new ProtonPassAdapter({ command: [process.execPath, stub("stub-pass-cli.js")], vault: "Personal", home });
    await assert.rejects(a.search("github.com"), /could not open 1 of the 2 logins whose title names github: .*network unreachable/);
  } finally {
    delete process.env.STUB_FAIL_VIEW_ITEM;
    rmrf(home);
  }
});

test("Proton Pass: the title word for a host", () => {
  for (const [host, want] of [
    ["github.com", "github"], ["www.github.com", "github"], ["accounts.google.com", "google"], ["foo.co.uk", "foo"],
    ["news.ycombinator.com", "ycombinator"], ["127.0.0.1", "127.0.0.1"], ["localhost", "localhost"], ["::1", "::1"],
    ["x.com", "x.com"], ["t.co", "t.co"], ["ab.example.io", "example"],
  ]) assert.equal(mainLabel(host), want, host);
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

test("1Password: search reads only op's list, fills read by id, the token never reaches argv", async () => {
  const home = tempHome();
  const pw = canary("OP");
  const other = canary("OPOTHER");
  try {
    const calls = stubVault(home, [
      { id: "aaaaaaaaaaaaaaaaaaaaaaaaaa", title: "GitHub", username: "carl@example.com", password: pw, urls: ["https://github.com/login"], totp: "246810" },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbb", title: "Bank", username: "carl", password: other, urls: ["https://bank.example"] },
      { id: "cccccccccccccccccccccccccc", title: "GitHub in another vault", username: "x", password: canary("OPVAULT"), urls: ["https://github.com"], vault: "Personal" },
      { id: "dddddddddddddddddddddddddd", title: "GitLab", username: "y", password: canary("OPLAB"), urls: ["https://gitlab.com"], totp: "135790", totpInline: false },
      { id: "eeeeeeeeeeeeeeeeeeeeeeeeee", title: "Example", username: "z", password: canary("OPBARE"), urls: ["example.org"] },
    ]);
    const token = "ops_test_" + canary("TOKEN");
    process.env.STUB_TOKEN = token;
    const tokenScript = join(home, "token.js");
    writeFileSync(tokenScript, `process.stdout.write(${JSON.stringify(token)})`);
    const a = new OnePasswordAdapter({ command: [process.execPath, stub("stub-op.js")], vault: "Agents", tokenCommand: [process.execPath, tokenScript] });
    assert.equal((await a.status()).ok, true);
    const found = await a.search("github.com");
    assert.deepEqual(found, [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaa", title: "GitHub", username: "carl@example.com", urls: ["https://github.com/login"], hasTotp: false }]);
    const s = await a.getSecret(found[0].id);
    assert.equal(s.password, pw);
    assert.equal(s.username, "carl@example.com");
    assert.equal(s.totp, "246810");
    assert.deepEqual((await a.search("example.org")).map((m) => m.urls), [["https://example.org"]], "a bare host saved in 1Password is read as https");
    const lab = await a.getSecret("dddddddddddddddddddddddddd");
    assert.equal(lab.totp, "135790", "falls back to op item get --otp when the JSON has no code");
    await assert.rejects(a.getSecret("cccccccccccccccccccccccccc"), /op item get failed/, "stays inside its vault");
    await assert.rejects(a.getSecret("../../etc"), /bad 1Password item id/);
    const log = calls.log();
    assert.ok(log.every((c) => c.hasToken && c.tokenOk), "every op call carries the service account token in its environment");
    assert.ok(log.filter((c) => c.argv[0] === "item").every((c) => c.argv.includes("--vault") && c.argv.includes("Agents")));
    assert.ok(log.filter((c) => c.argv[1] === "list").every((c) => !c.argv.includes("--reveal")), "search never asks op to reveal");
    const before = calls.log().length;
    await a.search("github.com");
    assert.deepEqual(calls.log().slice(before).map((c) => c.argv.slice(0, 2).join(" ")), ["item list"], "search reads nothing but the list");
    assertNoLeak(JSON.stringify(found), [pw, other], "search results");
    assertNoLeak(JSON.stringify(log), [pw, other, token], "op arguments");
    const bad = new OnePasswordAdapter({ command: [process.execPath, stub("stub-op.js")], vault: "Agents", tokenCommand: [process.execPath, "-e", "process.stdout.write('ops_wrong_' + 'x'.repeat(30))"] });
    const err = await bad.status().catch((e) => e);
    assert.match(String(err.message), /op whoami failed/);
    assertNoLeak(String(err.message), ["ops_wrong_" + "x".repeat(30)], "status error");
    assert.throws(() => new OnePasswordAdapter({ tokenCommand: ["x"] }), /needs a "vault"/);
  } finally {
    delete process.env.STUB_TOKEN;
    rmrf(home);
  }
});

test("1Password: the desktop app route needs a known account and passes no token", async () => {
  const home = tempHome();
  try {
    const calls = stubVault(home, [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaa", title: "GitHub", username: "u", password: canary("OPAPP"), urls: ["https://github.com"] }]);
    const a = new OnePasswordAdapter({ command: [process.execPath, stub("stub-op.js")] });
    assert.equal((await a.status()).ok, true);
    assert.equal((await a.search("github.com")).length, 1);
    assert.ok(calls.log().every((c) => !c.hasToken && !c.argv.includes("--vault")));
    writeFileSync(process.env.STUB_VAULT, JSON.stringify({ items: [], accounts: [] }));
    await assert.rejects(a.status(), /Integrate with 1Password CLI/);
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
    const list = createAdapters({ home, adapters: [{ type: "proton" }, { type: "bitwarden" }, { type: "keepassxc", database: "x.kdbx" }, { type: "1password" }] });
    assert.deepEqual(list.map((a) => a.name), ["proton", "bitwarden", "keepassxc", "1password"]);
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
      { type: "proton", sessionDir: "~/.touchfill/proton" },
      { type: "keepassxc", database: "~/vault.kdbx", keyFile: "/abs/key.keyx" },
    ] }));
    const cfg = loadConfig(home);
    assert.equal(cfg.adapters[0].sessionDir, join(homedir(), ".touchfill/proton"));
    assert.equal(cfg.adapters[1].database, join(homedir(), "vault.kdbx"));
    assert.equal(cfg.adapters[1].keyFile, "/abs/key.keyx", "absolute paths stay as they are");
    const [proton] = createAdapters(cfg);
    assert.equal(proton.env.PROTON_PASS_SESSION_DIR, join(homedir(), ".touchfill/proton"));
  } finally {
    rmrf(home);
  }
});
