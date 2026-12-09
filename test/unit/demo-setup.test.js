// demo/setup.mjs with the Proton Pass backend (the default since 2026-12-09), against the pass-cli stand-in.
// It must add the demo login in the person's own pass-cli session (never the agent's), hand the password
// to pass-cli on stdin only, reuse the login on a second run instead of editing it, and keep the
// password out of every file it writes except the site's salted hash.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { setupDemo, DEMO_TITLE, DEMO_EMAIL, findKeepassxcCli } from "../../demo/setup.mjs";
import { hashPassword } from "../../demo/site.mjs";
import { tempHome, rmrf, canary, assertNoLeak, readTree } from "../helpers/util.js";

const STUB = fileURLToPath(new URL("../helpers/stub-pass-cli.js", import.meta.url));
const VAULT = "New logins (agents)";
const PORT = 4611;
let root, brokerHome, stubVault, stubLog, saved;

const calls = () => readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const vaultItems = () => JSON.parse(readFileSync(stubVault, "utf8")).items;
const siteKnows = (dir, pw) => { const s = JSON.parse(readFileSync(join(dir, "site.json"), "utf8")); return s.email === DEMO_EMAIL && hashPassword(pw, s.salt) === s.hash; };

before(() => {
  root = tempHome("tf-demo-setup-");
  brokerHome = join(root, "broker");
  mkdirSync(brokerHome);
  writeFileSync(join(brokerHome, "config.json"), JSON.stringify({ adapters: [{ type: "proton", vault: VAULT, command: [process.execPath, STUB], sessionDir: join(brokerHome, "proton"), tokenCommand: ["true"] }] }));
  stubVault = join(root, "proton-vault.json"); // stands for Proton's servers, so it holds the password
  stubLog = join(root, "pass-cli-calls.jsonl");
  writeFileSync(stubVault, JSON.stringify({ items: [] }));
  writeFileSync(stubLog, "");
  saved = { ...process.env };
  Object.assign(process.env, {
    STUB_VAULT: stubVault, STUB_LOG: stubLog,
    // As if the shell running setup had an agent's session or token around: setup must not use them.
    PROTON_PASS_SESSION_DIR: join(root, "someone-elses-session"), PROTON_PASS_PERSONAL_ACCESS_TOKEN: "pst_not::used",
  });
});

after(() => {
  for (const k of ["STUB_VAULT", "STUB_LOG", "PROTON_PASS_SESSION_DIR", "PROTON_PASS_PERSONAL_ACCESS_TOKEN"]) {
    if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
  }
  rmrf(root);
});

test("makes the demo login in the person's own session, password on stdin only", () => {
  const PW = canary("DEMO");
  const dir = join(root, "demo1");
  const r = setupDemo({ home: dir, port: PORT, password: PW, brokerHome });
  assert.equal(r.backend, "proton");
  assert.equal(r.made, true);
  assert.equal(r.vault, VAULT, "the vault comes from the broker's Proton Pass adapter");
  assertNoLeak(JSON.stringify(r), [PW], "what setup returns");

  const items = vaultItems();
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].title, items[0].username, items[0].password, items[0].urls, items[0].vaultName],
    [DEMO_TITLE, DEMO_EMAIL, PW, [`http://127.0.0.1:${PORT}`], VAULT]);

  const log = calls();
  assert.ok(log.some((c) => c.argv.slice(0, 3).join(" ") === "item create login" && c.argv.includes("--from-template")));
  for (const c of log) {
    assertNoLeak(JSON.stringify(c.argv), [PW], "pass-cli's arguments");
    assert.equal(c.sessionDir, null, "setup used a session folder other than the person's own");
    assert.equal(c.tokenSet, false, "setup passed an agent token to pass-cli");
  }

  assert.ok(siteKnows(dir, PW), "the site's hash matches the password in Proton Pass");
  const demo = JSON.parse(readFileSync(join(dir, "demo.json"), "utf8"));
  assert.deepEqual([demo.backend, demo.brokerHome, demo.vault, demo.port], ["proton", brokerHome, VAULT, PORT]);
  for (const f of readTree(dir)) assertNoLeak(f.text, [PW], f.path);
  if (findKeepassxcCli()) {
    assert.equal(r.backup, true);
    const b = JSON.parse(readFileSync(join(dir, "backup-adapter.json"), "utf8"));
    assert.equal(b.type, "keepassxc");
    assert.ok(existsSync(b.database) && existsSync(b.keyFile));
  }
});

test("a second setup reuses the login in Proton Pass and never edits it", () => {
  const before = vaultItems();
  const n = calls().length;
  const dir = join(root, "demo2");
  const other = canary("OTHER");
  const r = setupDemo({ home: dir, port: PORT, password: other, brokerHome });
  assert.equal(r.made, false);
  assert.deepEqual(vaultItems(), before, "the vault did not change");
  const later = calls().slice(n);
  assert.ok(!later.some((c) => c.argv[0] === "item" && ["create", "update", "delete", "trash", "edit"].includes(c.argv[1])), JSON.stringify(later.map((c) => c.argv)));
  assert.ok(siteKnows(dir, before[0].password), "the site takes the password already in Proton Pass");
  assert.ok(!siteKnows(dir, other));
  for (const c of later) assertNoLeak(JSON.stringify(c.argv), [before[0].password], "pass-cli's arguments");
});

test("an existing demo folder needs --force; with it, setup runs again", () => {
  const dir = join(root, "demo2");
  assert.throws(() => setupDemo({ home: dir, port: PORT, brokerHome }), /already has a demo/);
  assert.equal(setupDemo({ home: dir, port: PORT, brokerHome, force: true }).made, false);
});

test("two demo logins with the same name: setup stops and says which", () => {
  const items = vaultItems();
  writeFileSync(stubVault, JSON.stringify({ items: [...items, { ...items[0], id: "dupe" }] }));
  try {
    assert.throws(() => setupDemo({ home: join(root, "demo3"), port: PORT, brokerHome }), (e) => e.message.includes(`2 logins called "${DEMO_TITLE}"`));
  } finally {
    writeFileSync(stubVault, JSON.stringify({ items }));
  }
});

test("no Proton Pass adapter in the broker: setup says to run touchfill setup proton", () => {
  const bare = join(root, "bare");
  mkdirSync(bare);
  writeFileSync(join(bare, "config.json"), JSON.stringify({ adapters: [] }));
  assert.throws(() => setupDemo({ home: join(root, "demo4"), port: PORT, brokerHome: bare }), /touchfill setup proton/);
  assert.throws(() => setupDemo({ home: join(root, "demo5"), port: PORT, brokerHome: join(root, "missing") }), /touchfill setup proton/);
});
