// The live demo's Proton Pass path, end to end and headless: demo/setup.mjs adds the demo login (a canary
// password) through a pass-cli stand-in, demo/site.mjs serves the North Pole Workshop on 127.0.0.1, the
// real extension runs in Chromium, and an "agent" signs in through a broker whose only adapter is Proton
// Pass. Then it looks for the canary everywhere the agent could. (The stand-in's vault file plays Proton's
// servers, so it is the one place the password is meant to be.)

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startDaemon } from "../../src/daemon.js";
import { AgentClient } from "../../src/agent-client.js";
import { createAdapters } from "../../src/adapters/index.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { tempHome, rmrf, canary, assertNoLeak, readTree, testConfig, sleep, extensionFor, closedPort } from "../helpers/util.js";
import { setupDemo, DEMO_TITLE, DEMO_EMAIL } from "../../demo/setup.mjs";
import { startWorkshop } from "../../demo/site.mjs";

const STUB = fileURLToPath(new URL("../helpers/stub-pass-cli.js", import.meta.url));
const PW = canary("PROTONDEMO");
let root, home, brokerHome, made, site, daemon, ctx, client, userDir, EXT, consoleLines = [];
const saved = {};

async function agentView(page) {
  return JSON.stringify({
    url: page.url(), title: await page.title(), html: await page.content(),
    values: await page.evaluate(() => [...document.querySelectorAll("input, textarea")].map((i) => i.value)),
    text: await page.evaluate(() => document.body.innerText),
    aria: await page.locator("body").ariaSnapshot(),
  });
}

before(async () => {
  root = tempHome("tf-pdemo-");
  home = join(root, "demo");
  brokerHome = join(root, "broker");
  mkdirSync(brokerHome);
  userDir = mkdtempSync(join(tmpdir(), "tf-pdemo-chrome-"));
  const adapters = [{ type: "proton", vault: "New logins (agents)", command: [process.execPath, STUB] }];
  writeFileSync(join(brokerHome, "config.json"), JSON.stringify({ adapters }));
  for (const k of ["STUB_VAULT", "STUB_LOG"]) saved[k] = process.env[k];
  process.env.STUB_VAULT = join(root, "proton-servers.json");
  process.env.STUB_LOG = join(root, "pass-cli-calls.jsonl");
  writeFileSync(process.env.STUB_VAULT, JSON.stringify({ items: [] }));

  const port = await closedPort();
  made = setupDemo({ home, port, password: PW, brokerHome });
  assert.equal(made.made, true);
  assertNoLeak(JSON.stringify(made), [PW], "what setup returns");
  site = await startWorkshop({ home, port });
  const config = { ...testConfig(brokerHome), adapters };
  const approver = new FakeApprover({
    login: (req) => {
      const c = req.candidates.find((x) => x.title === DEMO_TITLE);
      return c ? { decision: "approve", itemIds: [c.id] } : { decision: "deny", detail: "not the demo login" };
    },
  });
  daemon = await startDaemon({ approver, home: brokerHome, config, adapters: createAdapters({ ...config, home: brokerHome }), port: 0 });
  EXT = extensionFor(daemon.ext.port);
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  ctx.on("console", (m) => consoleLines.push(m.text()));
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
  for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  for (const d of [root, userDir, EXT]) if (d) rmrf(d);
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
  return { page, f, view };
}

test("Proton Pass demo: two-step sign-in to the Workshop with the login setup added", async () => {
  const { page, f, view } = await signIn("/login");
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.outcome, "signed_in");
  assert.match(page.url(), /\/workshop$/);
  assert.match(view, /People with access/);
  await page.close();
});

test("Proton Pass demo: the trap page still gets nothing", async () => {
  const before = site.received.length;
  const { page, f } = await signIn("/trap");
  assert.equal(f.outcome, "secret_visible");
  assert.equal(site.received.length, before, "nothing was sent to the site");
  await page.close();
});

test("Proton Pass demo: no canary in the demo folder, the broker's files, pass-cli's arguments or the console", () => {
  for (const f of [...readTree(home), ...readTree(brokerHome)]) assertNoLeak(f.text, [PW], f.path);
  for (const f of readTree(root).filter((x) => x.path.endsWith("pass-cli-calls.jsonl"))) assertNoLeak(f.text, [PW], "pass-cli's arguments");
  assertNoLeak(consoleLines.join("\n"), [PW], "browser console");
});
