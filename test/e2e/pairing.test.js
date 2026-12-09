// Regression test for a pairing race (found by CI on 2026-12-09). The broker sends "pairing" and,
// when the approval comes back at once, "paired" right after it. The extension used to handle the two
// messages at the same time, so on a slow machine "paired" could run before "pairing" had saved its
// state: the broker's key was never stored and every later command was dropped while the broker
// believed the extension was ready. Here the extension's session storage is slowed on purpose to
// open that window, and a command sent the moment the broker says "paired" has to get an answer.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { startDaemon } from "../../src/daemon.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { tempHome, rmrf, testConfig, sleep, extensionFor, closedPort } from "../helpers/util.js";

let EXT; // a copy of the extension that only knows the test broker's port (extensionFor)
let home, userDir, daemon, ctx, sw;

before(async () => {
  home = tempHome("tf-pair-");
  userDir = mkdtempSync(join(tmpdir(), "tf-pair-chrome-"));
  daemon = await startDaemon({ approver: new FakeApprover(), home, config: testConfig(home), adapters: [], port: 0 });
  // Start pointed at a dead port: this test slows the extension down first, then connects it itself.
  EXT = extensionFor(await closedPort());
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
});

after(async () => {
  await ctx?.close();
  await daemon?.close();
  if (home) rmrf(home);
  if (userDir) rmrf(userDir);
  if (EXT) rmrf(EXT);
});

test("an instant pairing approval on a slow extension: the first command still gets an answer", async () => {
  await sw.evaluate((port) => {
    // test harness only: make the extension slow to save session state, as on a busy machine
    const area = chrome.storage.session, orig = area.set.bind(area);
    area.set = (v) => new Promise((r) => setTimeout(r, 300)).then(() => orig(v));
    return chrome.storage.local.set({ port });
  }, daemon.ext.port);
  const t0 = Date.now();
  while (daemon.ext.describe().connected !== 1) {
    if (Date.now() - t0 > 30000) throw new Error("the extension never paired");
    await sleep(5);
  }
  const t1 = Date.now();
  // No tab shows this page, so the right answer is no_tab, and it has to come from the extension
  // well inside the broker's 8-second wait.
  await assert.rejects(daemon.ext.resolveTab("pair-race", "http://127.0.0.1:9/nothing"), (e) => e.code === "no_tab");
  assert.ok(Date.now() - t1 < 5000, `the extension answered after ${Date.now() - t1} ms`);
  const { brokerPub } = await sw.evaluate(() => chrome.storage.local.get("brokerPub"));
  assert.ok(brokerPub, "the extension kept the broker's key");
});

test("a command nobody answers is reported as the extension not answering, not as a missing tab", async () => {
  await sw.evaluate(() => { globalThis.WebSocket.prototype.send = function () {}; }); // test harness only: the extension goes mute
  await assert.rejects(daemon.ext.resolveTab("pair-race", "http://127.0.0.1:9/nothing"), (e) => e.code === "no_extension" && /did not answer/.test(e.message));
});
