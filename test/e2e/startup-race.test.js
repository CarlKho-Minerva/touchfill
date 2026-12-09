// Regression test for a startup race seen in Dia on the 128 on 2026-12-08. On a fresh install the
// extension's service worker calls connect() twice at once (its top-level call and onInstalled). Both
// found no key, each made its own and opened its own socket. The person approved one socket's pairing,
// the worker kept the other key, and every command after that was dropped: the broker reported "the
// touchfill browser extension did not answer", and a second pairing prompt appeared 30 seconds later.
//
// Here the broker is already listening on the extension's default port when the extension is installed,
// exactly as in Dia. Exactly one key may say hello, and the first command must be answered.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { startDaemon } from "../../src/daemon.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { tempHome, rmrf, testConfig, sleep, extensionFor } from "../helpers/util.js";

let home, userDir, extDir, daemon, ctx;

before(async () => {
  home = tempHome("tf-start-");
  userDir = mkdtempSync(join(tmpdir(), "tf-start-chrome-"));
  daemon = await startDaemon({ approver: new FakeApprover(), home, config: testConfig(home), adapters: [], port: 0 });
  extDir = extensionFor(daemon.ext.port);
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
});

after(async () => {
  await ctx?.close();
  await daemon?.close();
  for (const d of [home, userDir, extDir]) if (d) rmrf(d);
});

const pubs = () => new Set([...daemon.ext.conns].map((c) => c.pub).filter(Boolean));

test("a fresh install with the broker already listening makes one key and answers the first command", async () => {
  const t0 = Date.now();
  while (daemon.ext.describe().connected < 1) {
    if (Date.now() - t0 > 30000) throw new Error("the extension never paired");
    await sleep(10);
  }
  await sleep(1500); // room for a second socket to show up, as it did in Dia
  assert.equal(pubs().size, 1, `the broker saw ${pubs().size} different extension keys`);
  assert.equal(daemon.ext.describe().paired, 1, "more than one key was paired");

  const t1 = Date.now();
  await assert.rejects(daemon.ext.resolveTab("start-race", "http://127.0.0.1:9/nothing"), (e) => e.code === "no_tab");
  assert.ok(Date.now() - t1 < 5000, `the extension answered after ${Date.now() - t1} ms`);
});
