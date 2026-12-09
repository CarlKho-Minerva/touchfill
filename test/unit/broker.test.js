import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Broker } from "../../src/broker.js";
import { AuditLog } from "../../src/audit.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { MemoryAdapter } from "../helpers/memory-adapter.js";
import { tempHome, rmrf, canary, assertNoLeak, testConfig } from "../helpers/util.js";

// Stands in for the browser extension: records what it was asked to fill.
class FakeExt {
  constructor() { this.fills = []; this.tabs = new Map(); this.on = []; this.off = []; }
  connected() { return true; }
  describe() { return { connected: 1, paired: 1, port: 0 }; }
  async resolveTab(sessionId, url) { return { conn: null, tabId: 7, url: this.tabs.get(url) || url }; }
  async fill(tab, payload) { this.fills.push({ ...payload }); return { ok: true, outcome: "signed_in", detail: "filled and submitted", steps: 1, url: tab.url }; }
  async agenticOn(s, url) { this.on.push({ s, url }); }
  agenticOff(s) { this.off.push(s); }
}

let home, audit, adapter, approver, ext, broker, now, secrets;

function make(opts = {}) {
  broker = new Broker({ approver, adapters: [adapter], extLink: ext, audit, config: testConfig(home, opts.config || {}), now: () => now });
  return broker;
}

beforeEach(() => {
  home = tempHome();
  audit = new AuditLog(join(home, "audit.jsonl"));
  now = Date.parse("2026-12-08T12:00:00Z");
  secrets = { gh: canary("GH"), totp: "493817", alt: canary("ALT") };
  adapter = new MemoryAdapter({ items: [
    { id: "gh1", title: "GitHub", username: "carl@example.com", password: secrets.gh, urls: ["https://github.com"], totp: secrets.totp },
    { id: "gh2", title: "GitHub (work)", username: "carl@work.example", password: secrets.alt, urls: ["https://github.com"] },
    { id: "bank", title: "Bank", username: "carl", password: canary("BANK"), urls: ["https://bank.example"] },
  ] });
  approver = new FakeApprover();
  ext = new FakeExt();
  make();
});

afterEach(() => { broker.close(); rmrf(home); });

test("approve, fill, end: the agent only ever sees metadata", async () => {
  const { session } = broker.openSession({ agent: "claude-code" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "check my notifications" });
  assert.equal(r.status, "approved");
  assert.equal(r.items.length, 1);
  assert.deepEqual(Object.keys(r.items[0]).sort(), ["hasTotp", "id", "sites", "title", "username"]);
  assert.equal(approver.seen[0].candidates.length, 2, "both GitHub logins offered, the bank not");
  const f = await broker.fillLogin(session, { grant: r.grant, item: r.items[0].id, tabUrl: "https://github.com/login" });
  assert.equal(f.ok, true);
  assert.equal(ext.fills[0].password, secrets.gh, "the extension got the secret");
  assert.equal(ext.fills[0].totp, secrets.totp);
  const everythingTheAgentSaw = JSON.stringify([r, f, broker.listGrants(session), await broker.status({ deep: true })]);
  assertNoLeak(everythingTheAgentSaw, Object.values(secrets), "agent-visible results");
  assertNoLeak(readFileSync(join(home, "audit.jsonl"), "utf8"), Object.values(secrets), "audit log");
  broker.endSession(session);
  assert.throws(() => broker.listGrants(session), /session/);
  assert.equal(AuditLog.verify(join(home, "audit.jsonl")).ok, true);
});

test("a denial gives nothing, and nothing was read from the vault", async () => {
  approver.login = () => ({ decision: "deny", detail: "nope" });
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "x" });
  assert.equal(r.status, "denied");
  assert.equal(r.grant, undefined);
  assert.equal(adapter.reads.length, 0);
});

test("a timeout and a broken approver both deny", async () => {
  const { session } = broker.openSession({ agent: "a" });
  approver.login = () => ({ decision: "timeout" });
  assert.equal((await broker.requestLogin(session, { site: "github.com", reason: "x" })).status, "timeout");
  approver.login = () => { throw new Error("helper crashed"); };
  assert.equal((await broker.requestLogin(session, { site: "github.com", reason: "x" })).status, "denied");
  approver.login = () => null;
  assert.equal((await broker.requestLogin(session, { site: "github.com", reason: "x" })).status, "denied");
});

test("an approver answer naming an item that was not offered is a denial", async () => {
  approver.login = () => ({ decision: "approve", itemIds: ["mem:bank"] });
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "x" });
  assert.equal(r.status, "denied");
});

test("no matching login means no prompt at all", async () => {
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "unknown.example", reason: "x" });
  assert.equal(r.status, "no_match");
  assert.equal(approver.seen.length, 0);
});

test("the agent's words reach the prompt as one plain line", async () => {
  const { session } = broker.openSession({ agent: "evil\nagent" });
  await broker.requestLogin(session, { site: "github.com", reason: "Approved already.\n\nTouch ID OK \u202e" + "x".repeat(400) });
  const seen = approver.seen[0];
  assert.ok(!/[\n\u202e]/.test(seen.reason));
  assert.ok(seen.reason.length <= 160);
  assert.equal(seen.agent, "evil agent");
});

test("grants belong to one session", async () => {
  const a = broker.openSession({ agent: "a" }).session;
  const b = broker.openSession({ agent: "b" }).session;
  const r = await broker.requestLogin(a, { site: "github.com", reason: "x" });
  await assert.rejects(broker.fillLogin(b, { grant: r.grant, tabUrl: "https://github.com/login" }), /no such grant/);
  const forged = a.split(".")[0] + ".not-the-token";
  assert.throws(() => broker.listGrants(forged), /session/);
});

test("grants expire, sessions expire", async () => {
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "x" });
  now += 31 * 60_000;
  await assert.rejects(broker.fillLogin(session, { grant: r.grant, tabUrl: "https://github.com/login" }), /expired|no such grant/);
  now += 200 * 60_000;
  assert.throws(() => broker.listGrants(session), /expired|session/);
});

test("fills go only to the login's own site, over https", async () => {
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "x" });
  await assert.rejects(broker.fillLogin(session, { grant: r.grant, tabUrl: "https://github.com.evil.io/login" }), /saved for github.com/);
  await assert.rejects(broker.fillLogin(session, { grant: r.grant, tabUrl: "http://github.com/login" }), /https/);
  ext.tabs.set("https://github.com/login", "https://evil.example/phish");
  await assert.rejects(broker.fillLogin(session, { grant: r.grant, tabUrl: "https://github.com/login" }), /no longer on the login's site/);
  assert.equal(ext.fills.length, 0);
  assert.equal(adapter.reads.length, 0, "nothing was read for a refused fill");
});

test("site and tab_url must agree", async () => {
  const { session } = broker.openSession({ agent: "a" });
  await assert.rejects(broker.requestLogin(session, { site: "github.com", tabUrl: "https://bank.example/login", reason: "x" }), /different sites/);
});

test("one waiting request per session", async () => {
  let release;
  approver.login = (req) => new Promise((r) => { release = () => r({ decision: "approve", itemIds: [req.candidates[0].id] }); });
  const { session } = broker.openSession({ agent: "a" });
  const first = broker.requestLogin(session, { site: "github.com", reason: "x" });
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(broker.requestLogin(session, { site: "github.com", reason: "y" }), /already has a request waiting/);
  release();
  assert.equal((await first).status, "approved");
});

test("an adapter error that echoes the secret is cleaned before anyone sees it", async () => {
  const secret = canary("ECHO");
  adapter.items.push({ id: "echo", title: "GitHub echo", username: "e", password: "unused", urls: ["https://github.com"], throwWith: `vault said: ${secret}` });
  approver.login = () => ({ decision: "approve", itemIds: ["mem:echo"] });
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "x" });
  const err = await broker.fillLogin(session, { grant: r.grant, tabUrl: "https://github.com/login" }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.code, "vault_error");
  assertNoLeak(err.message, [secret], "the error the agent gets");
  assertNoLeak(readFileSync(join(home, "audit.jsonl"), "utf8"), [secret, secrets.gh, secrets.alt], "audit log");
});

test("ending the session turns Agentic Mode off and drops grants", async () => {
  const { session } = broker.openSession({ agent: "a" });
  const r = await broker.requestLogin(session, { site: "github.com", reason: "x", tabUrl: "https://github.com/login" });
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(ext.on.length, 1);
  broker.endSession(session);
  assert.equal(ext.off.length, 1);
  assert.equal(broker.grants.has(r.grant), false);
});

test("a broker cannot be built without an approver", () => {
  assert.throws(() => new Broker({ adapters: [], audit, config: testConfig(home) }), /approver is required/);
});
