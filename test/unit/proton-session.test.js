// Proton Pass agent sessions end after 2 hours (Proton's pass-cli docs). These tests check that
// touchfill logs its own agent back in, keeps the token out of every argument list, error, log and
// file but the one token file, never logs out a session folder that isn't its own, and that
// `touchfill setup proton` makes the agent from the person's own session without printing the token.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, readFileSync, existsSync, statSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ProtonPassAdapter, parseProtonToken } from "../../src/adapters/proton.js";
import { setupProton } from "../../src/setup-proton.js";
import { tempHome, rmrf, canary, assertNoLeak, readTree } from "../helpers/util.js";

const STUB = fileURLToPath(new URL("../helpers/stub-pass-cli.js", import.meta.url));
const SECURITY = [process.execPath, fileURLToPath(new URL("../helpers/stub-security.js", import.meta.url))];
const CLI = fileURLToPath(new URL("../../bin/touchfill.js", import.meta.url));
const VARS = ["STUB_VAULT", "STUB_LOG", "STUB_SESSION", "STUB_TOKEN", "STUB_SESSION_USES", "STUB_AGENT_EXISTS", "STUB_SLOW_FAIL_ITEM", "STUB_KEYCHAIN", "STUB_KEYCHAIN_LOCKED", "STUB_FAIL_WITH", "STUB_ALWAYS_GONE"];

/** A canary token in Proton's shape, so the parser accepts it and any leak is easy to find. */
const fakeToken = () => `pst_${canary("PATID").replace(/[^A-Za-z0-9]/g, "")}::${canary("PATKEY").replace(/[^A-Za-z0-9]/g, "")}`;

function world(home, items = []) {
  for (const k of VARS) delete process.env[k];
  const token = fakeToken();
  const vault = join(home, "vault.json");
  const log = join(home, "calls.jsonl");
  writeFileSync(vault, JSON.stringify({ items }));
  Object.assign(process.env, { STUB_VAULT: vault, STUB_LOG: log, STUB_SESSION: join(home, "agent-session.json"), STUB_TOKEN: token });
  return { token, log: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}
const cleanup = (home) => { for (const k of VARS) delete process.env[k]; rmrf(home); };
const tokenFileIn = (home, token) => { const p = join(home, "proton-token"); writeFileSync(p, token, { mode: 0o600 }); return p; };

test("parseProtonToken reads what agent create prints, a bare token, or nothing else", () => {
  const t = "pst_abc123::KEY_value+/=";
  assert.equal(parseProtonToken(JSON.stringify({ token: `PROTON_PASS_PERSONAL_ACCESS_TOKEN=${t}`, instruction: "x" })), t);
  assert.equal(parseProtonToken(`PROTON_PASS_PERSONAL_ACCESS_TOKEN=${t}\n`), t);
  assert.equal(parseProtonToken(` ${t} `), t);
  for (const bad of ["", "pst_abc", "hello", "pst_a b::c", "{not json", JSON.stringify({ token: "" })]) assert.equal(parseProtonToken(bad), null, bad);
});

test("Proton Pass: logs the agent back in once when its session has ended, with the token only in the environment", async () => {
  const home = tempHome("tf-pps-");
  try {
    const gh = canary("GH");
    const w = world(home, [
      { id: "AAAA1111", title: "GitHub", username: "carl@example.com", password: gh, urls: ["https://github.com"] },
      { id: "BBBB2222", title: "GitHub work", username: "carl@work.example", password: canary("GH2"), urls: ["https://github.com"] },
      { id: "CCCC3333", title: "github enterprise", username: "c", password: canary("GH3"), urls: ["https://github.com"] },
    ]);
    const sessionDir = join(home, "proton");
    const a = new ProtonPassAdapter({ command: [process.execPath, STUB], vault: "Personal", sessionDir, tokenFile: tokenFileIn(home, w.token), home });
    // No session at all yet: the first list logs in, then everything works.
    const found = await a.search("github.com");
    assert.equal(found.length, 3);
    let log = w.log();
    assert.equal(log.filter((c) => c.argv[0] === "login").length, 1, "logged in once");
    assert.ok(log.filter((c) => c.argv[0] === "login").every((c) => c.tokenSet && c.argv.length === 1), "login gets the token from its environment only");
    assert.ok(log.every((c) => c.sessionDir === sessionDir), "every call, logout included, used touchfill's own session folder");
    // The session ends in the middle of things (Proton's 2-hour limit): the list still works, then the
    // three views run side by side and all find it gone. touchfill logs in once, not three times, and
    // no late read logs out the fresh session the others are using.
    a.listCache = null;
    a.index = {};
    const before = w.log().filter((c) => c.argv[0] === "login").length;
    writeFileSync(process.env.STUB_SESSION, JSON.stringify({ uses: 0, gen: 0 })); // a session older than this test
    process.env.STUB_SESSION_USES = "1";
    process.env.STUB_SLOW_FAIL_ITEM = "CCCC3333"; // its failure arrives after the re-login is done
    const again = await a.search("github.com");
    delete process.env.STUB_SESSION_USES;
    delete process.env.STUB_SLOW_FAIL_ITEM;
    assert.equal(again.length, 3, "every login was still found");
    log = w.log();
    assert.equal(log.filter((c) => c.argv[0] === "login").length - before, 1, "one ended session, one login");
    const s = await a.getSecret("AAAA1111", { reason: "touchfill: test" });
    assert.equal(s.password, gh, "the approved fill reads the right password after logging back in");
    // The token is in no argument list, no file but its own, and nothing the adapter kept.
    assertNoLeak(JSON.stringify(log.map((c) => c.argv)), [w.token], "pass-cli arguments");
    for (const f of readTree(home).filter((f) => !f.path.endsWith("proton-token"))) assertNoLeak(f.text, [w.token], f.path);
    assertNoLeak(JSON.stringify(found), [w.token], "search results");
  } finally {
    cleanup(home);
  }
});

test("Proton Pass: a wrong or expired token is reported without the token, and a loose token file is refused", async () => {
  const home = tempHome("tf-pps-");
  try {
    const w = world(home, []);
    const wrong = fakeToken();
    const a = new ProtonPassAdapter({ command: [process.execPath, STUB], sessionDir: join(home, "proton"), tokenFile: tokenFileIn(home, wrong), home });
    const err = await a.search("github.com").then(() => null, (e) => e);
    assert.ok(err, "it failed");
    assert.match(err.message, /could not log back in.*setup proton --renew/);
    assertNoLeak(err.message, [wrong, w.token], "the error");
    if (process.platform !== "win32") {
      const loose = join(home, "loose-token");
      writeFileSync(loose, w.token, { mode: 0o644 });
      const b = new ProtonPassAdapter({ command: [process.execPath, STUB], sessionDir: join(home, "proton2"), tokenFile: loose, home });
      await assert.rejects(b.search("github.com"), /can be read by other users/);
    }
    const c = new ProtonPassAdapter({ command: [process.execPath, STUB], sessionDir: join(home, "proton3"), tokenFile: join(home, "missing"), home });
    await assert.rejects(c.search("github.com"), /token file .* is missing/);
  } finally {
    cleanup(home);
  }
});

test("Proton Pass: other errors never log the agent out or back in, and a session that stays ended is tried once", async () => {
  const home = tempHome("tf-pps-");
  try {
    const w = world(home, [{ id: "AAAA1111", title: "GitHub", username: "u", password: canary("GH"), urls: ["https://github.com"] }]);
    const a = new ProtonPassAdapter({ command: [process.execPath, STUB], sessionDir: join(home, "proton"), tokenFile: tokenFileIn(home, w.token), home });
    writeFileSync(process.env.STUB_SESSION, JSON.stringify({ uses: 0, gen: 0 }));
    const sessionCalls = () => w.log().filter((c) => c.argv[0] === "login" || c.argv[0] === "logout").length;
    // Failures a person would see on a bad day, none of them an ended session.
    for (const msg of ["Error: Vault not found", "Error: request failed with status 503 Service Unavailable",
      "Error: too many requests (429), try again later", "Error: network timeout while contacting the server",
      "Error: item not found", "Error: the item's token field could not be decoded"]) {
      process.env.STUB_FAIL_WITH = msg;
      await assert.rejects(a.search("github.com"), undefined, msg);
      await assert.rejects(a.getSecret("AAAA1111", { reason: "x" }), undefined, msg);
      assert.equal(sessionCalls(), 0, `"${msg}" must not log out or in`);
    }
    delete process.env.STUB_FAIL_WITH;
    // Proton keeps saying the session is gone, even right after a good login: one login, then an error, no loop.
    process.env.STUB_ALWAYS_GONE = "1";
    await assert.rejects(a.search("github.com"), /authenticated client/);
    const logins = w.log().filter((c) => c.argv[0] === "login").length;
    assert.equal(logins, 1, "logged in once, then gave up");
  } finally {
    cleanup(home);
  }
});

test("Proton Pass: never logs out a session folder that isn't touchfill's own, and says why it stopped", async () => {
  const home = tempHome("tf-pps-");
  try {
    const w = world(home, []);
    assert.throws(() => new ProtonPassAdapter({ command: [process.execPath, STUB], tokenFile: tokenFileIn(home, w.token), home }), /needs "sessionDir".*never yours/);
    // No token configured: an ended session is a clear error, and touchfill does not try to log in or out.
    const a = new ProtonPassAdapter({ command: [process.execPath, STUB], sessionDir: join(home, "proton"), home });
    await assert.rejects(a.search("github.com"), /not logged in .*2 hours.*setup proton/);
    assert.ok(!w.log().some((c) => c.argv[0] === "login" || c.argv[0] === "logout"));
  } finally {
    cleanup(home);
  }
});

test("touchfill setup proton: makes the agent in the person's own session, saves the token privately, prints it nowhere", async () => {
  const home = tempHome("tf-pps-");
  try {
    const w = world(home, [{ id: "AAAA1111", title: "GitHub", username: "u", password: canary("GH"), urls: ["https://github.com"] }]);
    const tfHome = join(home, "touchfill");
    mkdirSync(tfHome, { recursive: true });
    writeFileSync(join(tfHome, "config.json"), JSON.stringify({ adapters: [{ type: "keepassxc", database: "x.kdbx" }, { type: "proton", command: [process.execPath, STUB], vault: "Old" }] }));
    process.env.PROTON_PASS_SESSION_DIR = join(home, "someone-elses-agent"); // set in the shell: must not leak into agent create
    process.env.PROTON_PASS_PERSONAL_ACCESS_TOKEN = "pst_someoneelse::x"; // nor an agent's token
    let r;
    try {
      r = await setupProton({ home: tfHome, vault: "Personal", expiration: "1m", store: "file" });
    } finally {
      delete process.env.PROTON_PASS_SESSION_DIR;
      delete process.env.PROTON_PASS_PERSONAL_ACCESS_TOKEN;
    }
    assert.equal(r.logins, 1);
    const log = w.log();
    const create = log.find((c) => c.argv[0] === "agent");
    assert.deepEqual(create.argv, ["agent", "create", "touchfill", "--expiration", "1m", "--vault", "Personal"]);
    assert.equal(create.sessionDir, null, "agent create ran in the person's own session");
    assert.equal(create.tokenSet, false, "with no agent token in its environment");
    assert.ok(log.filter((c) => c.argv[0] !== "agent").every((c) => c.sessionDir === join(tfHome, "proton")), "everything else in touchfill's own folder");
    const tokenFile = join(tfHome, "proton-token");
    assert.equal(r.where, tokenFile);
    assert.equal(readFileSync(tokenFile, "utf8"), w.token);
    if (process.platform !== "win32") assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    const cfg = JSON.parse(readFileSync(join(tfHome, "config.json"), "utf8"));
    assert.equal(cfg.adapters.length, 2, "the other adapter is kept");
    assert.deepEqual({ ...cfg.adapters[1], command: undefined }, { type: "proton", command: undefined, vault: "Personal", sessionDir: join(tfHome, "proton"), tokenFile });
    assertNoLeak(JSON.stringify(log.map((c) => c.argv)), [w.token], "pass-cli arguments");
    assertNoLeak(JSON.stringify(r), [w.token], "what setup returns");
    for (const f of readTree(home).filter((f) => !f.path.endsWith("proton-token"))) assertNoLeak(f.text, [w.token], f.path);
    // An agent with that name already exists: say how to renew, change nothing.
    process.env.STUB_AGENT_EXISTS = "1";
    await assert.rejects(setupProton({ home: tfHome, store: "file" }), /already exists.*--renew/);
    const renewed = await setupProton({ home: tfHome, renew: true, expiration: "3m", store: "file" });
    assert.equal(renewed.renewed, true);
    assert.ok(w.log().some((c) => c.argv.join(" ") === "agent renew touchfill --expiration 3m --output json"));
    await assert.rejects(setupProton({ home: tfHome, expiration: "forever" }), /--expiration must be one of/);
    // A config.json that can't be read stops setup before an agent is made, and is left as it was.
    const callsBefore = w.log().length;
    writeFileSync(join(tfHome, "config.json"), "{ not json");
    await assert.rejects(setupProton({ home: tfHome, renew: true }), /cannot read .*config.json.*nothing was changed/);
    writeFileSync(join(tfHome, "config.json"), JSON.stringify({ adapters: { type: "proton" } }));
    await assert.rejects(setupProton({ home: tfHome, renew: true }), /is not a touchfill config/);
    assert.equal(w.log().length, callsBefore, "pass-cli was never run");
    assert.equal(readFileSync(join(tfHome, "config.json"), "utf8"), JSON.stringify({ adapters: { type: "proton" } }));
    await assert.rejects(setupProton({ home: tfHome, name: "bad name; rm" }), /agent name/);
  } finally {
    cleanup(home);
  }
});

test("touchfill setup proton from the command line: the token is not in what it prints", () => {
  const home = tempHome("tf-pps-");
  try {
    const w = world(home, []);
    const tfHome = join(home, "touchfill");
    mkdirSync(tfHome, { recursive: true });
    writeFileSync(join(tfHome, "config.json"), JSON.stringify({ adapters: [{ type: "proton", command: [process.execPath, STUB] }] }));
    const out = spawnSync(process.execPath, [CLI, "setup", "proton", "--vault", "Personal", "--token-file"], { env: { ...process.env, TOUCHFILL_HOME: tfHome }, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /Made the Proton Pass agent "touchfill"/);
    assert.match(out.stdout, /can see 0 logins/);
    assertNoLeak(out.stdout + out.stderr, [w.token], "the command's output");
    assert.ok(existsSync(join(tfHome, "proton-token")), "--token-file chose the file, on every platform");
    // Flags with no value: --renew and --token-file must not swallow the word after them.
    const renew = spawnSync(process.execPath, [CLI, "setup", "proton", "--token-file", "--renew", "--vault", "Personal"], { env: { ...process.env, TOUCHFILL_HOME: tfHome, STUB_AGENT_EXISTS: "1" }, encoding: "utf8" });
    assert.equal(renew.status, 0, renew.stderr);
    assert.match(renew.stdout, /^Renewed the Proton Pass agent "touchfill" with access to vault Personal/);
    assertNoLeak(renew.stdout + renew.stderr, [w.token], "the renew command's output");
    const bad = spawnSync(process.execPath, [CLI, "setup", "bitwarden"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  } finally {
    cleanup(home);
  }
});

test("touchfill setup proton on a Mac: the token goes into the keychain through stdin, and the broker reads it back to log in", async () => {
  const home = tempHome("tf-pps-");
  try {
    const w = world(home, [{ id: "AAAA1111", title: "GitHub", username: "u", password: canary("GH"), urls: ["https://github.com"] }]);
    process.env.STUB_KEYCHAIN = join(home, "keychain.json");
    const tfHome = join(home, "touchfill");
    mkdirSync(tfHome, { recursive: true });
    writeFileSync(join(tfHome, "config.json"), JSON.stringify({ adapters: [{ type: "proton", command: [process.execPath, STUB], tokenFile: "/old/file" }] }));
    const r = await setupProton({ home: tfHome, store: "keychain", security: SECURITY });
    assert.equal(r.where, "your login keychain (service touchfill-proton, account touchfill)");
    const cfg = JSON.parse(readFileSync(join(tfHome, "config.json"), "utf8"));
    assert.deepEqual(cfg.adapters[0].tokenCommand, [...SECURITY, "find-generic-password", "-a", "touchfill", "-s", "touchfill-proton", "-w"]);
    assert.equal(cfg.adapters[0].tokenFile, undefined, "the old token file setting is gone");
    assert.ok(!existsSync(join(tfHome, "proton-token")), "no token file was written");
    // The broker's adapter, built from that config, logs back in with the keychain's copy.
    rmrf(process.env.STUB_SESSION);
    const a = new ProtonPassAdapter({ ...cfg.adapters[0], home: tfHome });
    assert.equal((await a.search("github.com")).length, 1);
    const log = w.log();
    assertNoLeak(JSON.stringify(log.map((c) => c.argv)), [w.token], "pass-cli and security arguments");
    for (const f of readTree(home).filter((f) => !f.path.endsWith("keychain.json"))) assertNoLeak(f.text, [w.token], f.path);
    // A keychain that can't be written (ssh, locked): a clear error, no token anywhere.
    process.env.STUB_KEYCHAIN_LOCKED = "1";
    const err = await setupProton({ home: tfHome, store: "keychain", security: SECURITY, renew: true }).then(() => null, (e) => e);
    assert.match(err.message, /could not be saved in your login keychain.*own Terminal.*--renew/);
    assertNoLeak(err.message, [w.token], "the error");
  } finally {
    cleanup(home);
  }
});
