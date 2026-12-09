// End to end: the real extension in Chromium, the real broker, a local login site, and an "agent"
// that talks to the broker the way the MCP server does and reads the page the way a DevTools agent
// would. Canary passwords are planted in the vault; after every scenario the test looks for them in
// everything the agent could see.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomInt } from "node:crypto";
import { chromium } from "playwright";
import { startDaemon } from "../../src/daemon.js";
import { AgentClient } from "../../src/agent-client.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { MemoryAdapter } from "../helpers/memory-adapter.js";
import { startSite } from "../helpers/login-site.js";
import { tempHome, rmrf, canary, assertNoLeak, readTree, testConfig, sleep, extensionFor } from "../helpers/util.js";
import { keepassxcCli, makeKdbx } from "../helpers/kdbx.js";
import { KeePassXCAdapter } from "../../src/adapters/keepassxc.js";

let EXT; // a copy of the extension that only knows the test broker's port (extensionFor)
const S = {
  user: "tester@example.com", pass: canary("MAIN"),
  totpUser: "totp@example.com", totpPass: canary("TOTP"),
  // Eight random digits: a one-time code is a secret too, and this one is unlikely to turn up by chance.
  totpCode: String(10_000_000 + randomInt(89_999_999)),
  wrong: canary("WRONG"), kpxUser: "kpx@example.com", kpx: canary("KPX"),
};
const ALL = [S.pass, S.totpPass, S.totpCode, S.wrong, S.kpx];

let home, site, daemon, ctx, client, approver, want, userDir, consoleLines = [];

async function waitFor(fn, ms = 15000, what = "condition") {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  home = tempHome("bf-e2e-");
  userDir = mkdtempSync(join(tmpdir(), "bf-chrome-"));
  site = await startSite({
    user: S.user, pass: S.pass, totpUser: S.totpUser, totpPass: S.totpPass, totpCode: S.totpCode,
    extraAccounts: [{ user: S.kpxUser, pass: S.kpx }],
  });
  const o = site.origin;
  const mem = new MemoryAdapter({ items: [
    { id: "main", title: "Test site", username: S.user, password: S.pass, urls: [o] },
    { id: "totp", title: "Test site with 2FA", username: S.totpUser, password: S.totpPass, urls: [o], totp: S.totpCode },
    { id: "wrong", title: "Test site, old password", username: S.user, password: S.wrong, urls: [o] },
  ] });
  const adapters = [mem];
  if (keepassxcCli()) {
    const k = makeKdbx(home, [{ title: "KeePassXC test site", username: S.kpxUser, password: S.kpx, url: o }]);
    adapters.push(new KeePassXCAdapter({ bin: k.bin, database: k.db, keyFile: k.keyFile }));
  }
  approver = new FakeApprover({
    login: (req) => {
      const c = req.candidates.find((x) => x.title === want);
      return c ? { decision: "approve", itemIds: [c.id] } : { decision: "deny", detail: "test said no" };
    },
  });
  daemon = await startDaemon({ approver, home, config: testConfig(home), adapters, port: 0 });
  EXT = extensionFor(daemon.ext.port);
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  ctx.on("console", (m) => consoleLines.push(m.text()));
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate((port) => chrome.storage.local.set({ port }), daemon.ext.port); // test harness only
  await waitFor(() => daemon.ext.describe().connected === 1, 30000, "the extension to pair and connect");
  client = await AgentClient.connect(daemon.socketPath);
});

after(async () => {
  client?.close();
  await ctx?.close();
  await daemon?.close();
  await site?.close();
  rmrf(home);
  rmrf(userDir);
  if (EXT) rmrf(EXT);
});

/** Everything a DevTools-driving agent could read from the tab right now. */
async function agentView(page) {
  return JSON.stringify({
    url: page.url(),
    title: await page.title(),
    html: await page.content(),
    values: await page.evaluate(() => [...document.querySelectorAll("input, textarea")].map((i) => i.value)),
    text: await page.evaluate(() => document.body.innerText),
    aria: await page.locator("body").ariaSnapshot(),
  });
}

async function signIn(path, item, { session } = {}) {
  want = item;
  const page = await ctx.newPage();
  await page.goto(site.origin + path);
  const s = session || (await client.call("session.open", { agent: "e2e-agent" })).session;
  const r = await client.call("login.request", { session: s, site: "127.0.0.1", reason: "e2e test", tabUrl: page.url() });
  let f = null;
  if (r.status === "approved") f = await client.call("login.fill", { session: s, grant: r.grant, tabUrl: page.url() }).catch((e) => ({ error: e.message, code: e.code }));
  await page.waitForLoadState("load").catch(() => {});
  const view = await agentView(page);
  assertNoLeak(JSON.stringify([r, f]), ALL, `agent results for ${path}`);
  assertNoLeak(view, ALL, `the page an agent sees after ${path}`);
  return { page, r, f, s, view };
}

const posted = (path) => site.received.filter((x) => x.path === path);

test("pairing happened through the approver, with a six-digit code", () => {
  const pair = approver.seen.find((x) => x.kind === "pair");
  assert.match(pair.code, /^\d{3} \d{3}$/);
});

test("positive control: what an agent sees of a page does contain a secret planted in each place checked", async () => {
  const page = await ctx.newPage();
  await page.goto(site.origin + "/login");
  const places = {
    title: (s) => { document.title = s; },
    text: (s) => { document.body.append(s); },
    field: (s) => { document.querySelector("input[type=email]").value = s; },
    label: (s) => { document.querySelector("button").setAttribute("aria-label", s); },
    address: (s) => { history.replaceState(null, "", "#" + s); },
  };
  for (const [where, plant] of Object.entries(places)) {
    const s = canary("CTRL");
    await page.goto(site.origin + "/login");
    await page.evaluate(`(${plant.toString()})(${JSON.stringify(s)})`);
    const view = await agentView(page);
    assert.throws(() => assertNoLeak(view, [s], where), /secret leaked/, `a secret in the page's ${where} must be caught`);
  }
  await page.close();
});

test("plain sign-in form: filled, submitted, signed in", async () => {
  const before = posted("/session").length;
  const { page, f } = await signIn("/login", "Test site");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.outcome, "signed_in");
  assert.match(page.url(), /\/home$/);
  const got = posted("/session").slice(before);
  assert.equal(got.length, 1);
  assert.equal(got[0].password, S.pass, "the website, and only the website, got the password");
  await page.close();
});

test("two-step sign-in (email page, then password page)", async () => {
  const { page, f } = await signIn("/two-step", "Test site");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.detail, "filled and submitted 2 steps");
  assert.match(page.url(), /\/home$/);
  await page.close();
});

test("password, then a one-time code from the vault", async () => {
  const { page, f } = await signIn("/totp", "Test site with 2FA");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.match(page.url(), /\/home$/);
  assert.equal(posted("/totp/code").at(-1).code, S.totpCode);
  await page.close();
});

test("a page whose own script signs in (no form element)", async () => {
  const { page, f } = await signIn("/spa", "Test site");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.match(page.url(), /\/home$/);
  await page.close();
});

test("a wrong saved password: the site refuses, touchfill says so, the page holds nothing", async () => {
  const { page, f } = await signIn("/wrong", "Test site, old password");
  assert.equal(f.ok, false);
  assert.equal(f.outcome, "rejected");
  await page.close();
});

test("a hostile page that echoes the password: caught, removed, never submitted", async () => {
  const before = site.received.length;
  const { page, f, view } = await signIn("/echo", "Test site");
  assert.equal(f.ok, false);
  assert.equal(f.outcome, "secret_visible");
  assert.equal(site.received.length, before, "nothing was sent");
  assert.ok(!view.includes(S.pass));
  await page.close();
});

test("a GET form, which would put the password in the address bar: refused", async () => {
  const before = site.received.length;
  const { page, f } = await signIn("/get", "Test site");
  assert.equal(f.outcome, "get_form");
  assert.ok(!page.url().includes("password"));
  assert.equal(site.received.length, before);
  await page.close();
});

test("a form that never submits: touchfill clears what it filled", async () => {
  const { page, f } = await signIn("/stuck", "Test site");
  assert.equal(f.outcome, "not_submitted");
  const values = await page.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value));
  assert.ok(values.every((v) => v === ""), "both boxes are empty again");
  await page.close();
});

test("a sign-up form (two password boxes): nothing is filled", async () => {
  const { page, f } = await signIn("/signup", "Test site");
  assert.equal(f.outcome, "signup_form");
  await page.close();
});

test("sign in beside sign up on one page (Hacker News's markup): only the sign-in form is filled and sent", async () => {
  const signedBefore = posted("/hn/login").length;
  const joinBefore = posted("/join").length;
  const { page, f } = await signIn("/login-or-join", "Test site");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.outcome, "signed_in");
  const sent = posted("/hn/login").slice(signedBefore);
  assert.equal(sent.length, 1, "the sign-in form was sent");
  assert.ok(sent[0].acct && sent[0].pw, "with the username in its unhelpfully named box and the password");
  assert.equal(posted("/join").length, joinBefore, "the create-account form was not");
  await page.close();
});

test("sign in beside sign up: boxes outside the sign-in form, and its search box, are left alone", async () => {
  const signedBefore = posted("/hn/login").length;
  const joinBefore = posted("/join").length;
  const { page, f } = await signIn("/login-join-extras", "Test site");
  assert.equal(f.ok, true, JSON.stringify(f));
  const sent = posted("/hn/login").slice(signedBefore);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]["site-search"], "", "the search box stayed empty");
  assert.ok(sent[0].acct && sent[0].pw, "the username went in the one plain box before the password");
  assert.equal(posted("/join").length, joinBefore, "the create-account form was not sent");
  await page.close();
});

test("a new-password form whose button says log in, beside a join form: refused, nothing sent", async () => {
  const joinBefore = posted("/join").length;
  const { page, f } = await signIn("/new-password-says-login", "Test site");
  assert.equal(f.outcome, "signup_form");
  assert.equal(posted("/join").length, joinBefore);
  await page.close();
});

test("two forms that both say log in: refused, nothing sent", async () => {
  const signedBefore = posted("/session").length;
  const joinBefore = posted("/join").length;
  const { page, f } = await signIn("/two-logins", "Test site");
  assert.equal(f.outcome, "ambiguous_form");
  assert.equal(posted("/session").length, signedBefore);
  assert.equal(posted("/join").length, joinBefore);
  await page.close();
});

test("a look-alike address (localhost instead of 127.0.0.1): refused before the vault is read", async () => {
  want = "Test site";
  const page = await ctx.newPage();
  await page.goto(`http://localhost:${site.port}/login`);
  const { session } = await client.call("session.open", { agent: "e2e-agent" });
  const r = await client.call("login.request", { session, site: "localhost", reason: "x", tabUrl: page.url() });
  assert.equal(r.status, "no_match", "no login is saved for localhost");
  await page.close();
});

test("denied: nothing happens", async () => {
  const before = site.received.length;
  const { page, r, f } = await signIn("/login", "nobody");
  assert.equal(r.status, "denied");
  assert.equal(f, null);
  assert.equal(site.received.length, before);
  await page.close();
});

test("the fill code writes nothing into a page that is not on the origin the extension just checked", async () => {
  const { pageOp } = await import("../../extension/page-ops.js");
  const page = await ctx.newPage();
  await page.goto(site.origin + "/login");
  const call = (origin) => page.evaluate(`(${pageOp.toString()})("fill", ${JSON.stringify({
    u: S.user, p: S.pass, t: "", need: { user: true, pass: true, totp: false }, mark: "m", origin,
  })})`);
  assert.deepEqual(await call(`http://localhost:${site.port}`), { refused: "site_moved" });
  assert.deepEqual(await call(undefined), { refused: "site_moved" });
  const values = await page.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value));
  assert.ok(values.every((v) => v === ""), "nothing was written");
  await page.close();
});

test("Agentic Mode: a password manager's pop-up is hidden while the agent holds the tab, back after", async () => {
  want = "Test site";
  const page = await ctx.newPage();
  await page.goto(site.origin + "/overlay");
  const shown = () => page.evaluate(() => getComputedStyle(document.getElementById("pm")).display);
  assert.equal(await shown(), "block");
  const { session } = await client.call("session.open", { agent: "e2e-agent" });
  const r = await client.call("login.request", { session, site: "127.0.0.1", reason: "x", tabUrl: page.url() });
  assert.equal(r.status, "approved");
  await waitFor(async () => (await shown()) === "none", 10000, "the pop-up to hide");
  await client.call("session.end", { session });
  await waitFor(async () => (await shown()) === "block", 10000, "the pop-up to come back");
  await page.close();
});

test("KeePassXC, a real vault file: signs in", { skip: !keepassxcCli() && "keepassxc-cli not installed" }, async () => {
  const before = posted("/session").length;
  const { page, f } = await signIn("/login", "KeePassXC test site");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(posted("/session").slice(before)[0].password, S.kpx);
  await page.close();
});

test("after everything: no secret in the broker's files, the audit log, or the browser console", () => {
  for (const f of readTree(home).filter((f) => !/test\.(kdbx|keyx)$/.test(f.path))) assertNoLeak(f.text, ALL, f.path);
  assertNoLeak(consoleLines.join("\n"), ALL, "browser console");
});
