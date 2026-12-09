// The live demo's path, end to end and headless: demo/setup.mjs makes a real KeePassXC vault with a
// canary password, demo/site.mjs serves the North Pole Workshop on 127.0.0.1, the real extension runs
// in Chromium, and an "agent" signs in through the broker. Then it looks for the canary everywhere the
// agent could. Runs where keepassxc-cli is installed (CI installs it on Linux).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import { chromium } from "playwright";
import { startDaemon } from "../../src/daemon.js";
import { AgentClient } from "../../src/agent-client.js";
import { createAdapters } from "../../src/adapters/index.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { tempHome, rmrf, canary, assertNoLeak, readTree, testConfig, sleep, extensionFor } from "../helpers/util.js";
import { setupDemo, findKeepassxcCli, DEMO_TITLE, DEMO_EMAIL } from "../../demo/setup.mjs";
import { startWorkshop } from "../../demo/site.mjs";

let EXT; // a copy of the extension that only knows the test broker's port (extensionFor)
const skip = !findKeepassxcCli() && "keepassxc-cli not installed";
const PW = canary("DEMO");
let home, made, site, daemon, ctx, client, userDir, consoleLines = [];

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function agentView(page) {
  return JSON.stringify({
    url: page.url(), title: await page.title(), html: await page.content(),
    values: await page.evaluate(() => [...document.querySelectorAll("input, textarea")].map((i) => i.value)),
    text: await page.evaluate(() => document.body.innerText),
    aria: await page.locator("body").ariaSnapshot(),
  });
}

before(async () => {
  if (skip) return;
  home = tempHome("tf-demo-");
  userDir = mkdtempSync(join(tmpdir(), "tf-demo-chrome-"));
  const port = await freePort();
  made = setupDemo({ home, port, password: PW, backend: "keepassxc" });
  assertNoLeak(JSON.stringify(made), [PW], "what setup returns");
  site = await startWorkshop({ home, port });
  const config = { ...testConfig(made.brokerHome), adapters: JSON.parse(readFileSync(join(made.brokerHome, "config.json"), "utf8")).adapters };
  const approver = new FakeApprover({
    login: (req) => {
      const c = req.candidates.find((x) => x.title === DEMO_TITLE);
      return c ? { decision: "approve", itemIds: [c.id] } : { decision: "deny", detail: "not the demo login" };
    },
  });
  daemon = await startDaemon({ approver, home: made.brokerHome, config, adapters: createAdapters({ ...config, home: made.brokerHome }), port: 0 });
  EXT = extensionFor(daemon.ext.port);
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  ctx.on("console", (m) => consoleLines.push(m.text()));
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate((p) => chrome.storage.local.set({ port: p }), daemon.ext.port); // test harness only
  const t0 = Date.now();
  while (daemon.ext.describe().connected !== 1) {
    if (Date.now() - t0 > 30000) throw new Error("the extension never connected");
    await sleep(100);
  }
  client = await AgentClient.connect(daemon.socketPath);
});

after(async () => {
  client?.close();
  await ctx?.close();
  await daemon?.close();
  await site?.close();
  if (home) rmrf(home);
  if (userDir) rmrf(userDir);
  if (EXT) rmrf(EXT);
});

async function signIn(path) {
  const page = await ctx.newPage();
  await page.goto(site.origin + path);
  const { session } = await client.call("session.open", { agent: "demo-agent" });
  const r = await client.call("login.request", { session, site: site.origin, reason: "check who has admin access", tabUrl: page.url() });
  assert.equal(r.status, "approved", JSON.stringify(r));
  assert.deepEqual(r.items.map((i) => [i.title, i.username]), [[DEMO_TITLE, DEMO_EMAIL]]);
  const f = await client.call("login.fill", { session, grant: r.grant, tabUrl: page.url() }).catch((e) => ({ error: e.message, code: e.code }));
  await page.waitForLoadState("load").catch(() => {});
  const view = await agentView(page);
  assertNoLeak(JSON.stringify([r, f]), [PW], `agent results for ${path}`);
  assertNoLeak(view, [PW], `the page after ${path}`);
  return { page, r, f, view };
}

test("demo: two-step sign-in to the Workshop from the KeePassXC demo vault", { skip }, async () => {
  const { page, f, view } = await signIn("/login");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.outcome, "signed_in");
  assert.match(page.url(), /\/workshop$/);
  assert.match(view, /People with access/);
  assert.match(view, /old-gift-import/);
  await page.close();
});

test("demo: the trap page copies the password box; touchfill catches it and sends nothing", { skip }, async () => {
  const before = site.received.length;
  const { page, f } = await signIn("/trap");
  assert.equal(f.ok, false);
  assert.equal(f.outcome, "secret_visible");
  assert.equal(site.received.length, before, "nothing was sent to the site");
  await page.close();
});

test("demo site: no dashboard without a session, with a wrong password, or with a made-up cookie", { skip }, async () => {
  const get = (path, cookie) => fetch(site.origin + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  let r = await get("/workshop");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/login");
  r = await get("/workshop", "npw=" + "A".repeat(32));
  assert.equal(r.status, 303, "a made-up session cookie gets nothing");
  r = await fetch(site.origin + "/login/password", {
    method: "POST", redirect: "manual",
    body: new URLSearchParams({ email: DEMO_EMAIL, password: canary("NOPE") }),
  });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("set-cookie"), null, "a wrong password gets no session");
  r = await fetch(site.origin + "/login/password", {
    method: "POST", redirect: "manual",
    body: new URLSearchParams({ email: "someone@workshop.test", password: PW }),
  });
  assert.equal(r.status, 401, "the right password with the wrong email gets nothing");
});

test("demo: no canary in the broker's files, the audit log or the browser console", { skip }, () => {
  // Everything setup made: the broker folder, site.json and the key file. (The vault itself is encrypted.)
  const files = readTree(made.dir);
  assert.ok(files.some((f) => f.path.endsWith("site.json")) && files.some((f) => f.path.endsWith("config.json")));
  for (const f of files) assertNoLeak(f.text, [PW], f.path);
  assertNoLeak(consoleLines.join("\n"), [PW], "browser console");
});
