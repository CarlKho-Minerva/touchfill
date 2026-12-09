// A browser whose pairing is declined stops asking. Before this, the extension reconnected two
// seconds after the broker closed it and the broker asked the person again, so a copy of the
// extension nobody meant to pair (one in a second browser profile, 2026-12-09) put a new prompt on
// the screen every couple of minutes. Now it stays quiet until the person presses Pair again on its
// settings page, which asks once with a new key.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { startDaemon } from "../../src/daemon.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { tempHome, rmrf, testConfig, sleep, extensionFor } from "../helpers/util.js";

let EXT, home, userDir, daemon, ctx, sw, approver;
const answers = [{ decision: "deny" }];
const prompts = () => approver.seen.filter((r) => r.kind === "pair").length;

async function until(what, fn, ms = 20000) {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

before(async () => {
  home = tempHome("tf-pairno-");
  userDir = mkdtempSync(join(tmpdir(), "tf-pairno-chrome-"));
  approver = new FakeApprover({ pair: () => answers.shift() || { decision: "approve" } });
  daemon = await startDaemon({ approver, home, config: testConfig(home), adapters: [], port: 0 });
  EXT = extensionFor(daemon.ext.port);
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

test("after a declined pairing the extension stays quiet until Pair again, which pairs with a new key", async () => {
  await until("the first pairing prompt", () => prompts() === 1);
  await until("the extension to stop asking", async () => (await sw.evaluate(() => chrome.storage.local.get("pairHold"))).pairHold === true);
  const firstKey = await sw.evaluate(() => new Promise((r) => {
    const q = indexedDB.open("touchfill", 1);
    q.onsuccess = () => { const g = q.result.transaction("keys").objectStore("keys").get("ext"); g.onsuccess = () => r(g.result && g.result.pub); };
  }));

  // Long enough for several rounds of the old behaviour (reconnect 2 s after each close). The broker
  // alone would keep the prompt count at one, so count connection attempts too: only the extension's
  // hold keeps that at zero.
  let attempts = 0;
  daemon.ext.wss.on("connection", () => attempts++);
  await sleep(9000);
  assert.equal(attempts, 0, "the extension did not try to connect again");
  assert.equal(prompts(), 1, "the person was asked once");
  assert.deepEqual(daemon.ext.describe(), { port: daemon.ext.port, connected: 0, waitingToPair: 0, paired: 0 });

  // The settings page says why and offers Pair again.
  const id = new URL(sw.url()).host;
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/options.html`);
  await page.locator("#again").waitFor({ state: "visible" });
  assert.match(await page.locator("#state").innerText(), /declined or nobody answered/);

  daemon.ext.lastPairAt = 0; // test only: skip the 30-second gap between prompts
  await page.locator("#again").click();
  await until("the new key to pair", () => daemon.ext.describe().connected === 1);
  assert.equal(prompts(), 2);
  const { pairHold } = await sw.evaluate(() => chrome.storage.local.get("pairHold"));
  assert.equal(pairHold, undefined, "Pair again cleared the hold");
  const secondKey = daemon.ext.paired[0].pub;
  assert.notEqual(secondKey, firstKey, "Pair again made a new key");
  await page.locator("#again").waitFor({ state: "hidden" });
  // Paired for real: a command gets the extension's answer (no tab shows this page).
  await assert.rejects(daemon.ext.resolveTab("pair-again", "http://127.0.0.1:9/nothing"), (e) => e.code === "no_tab");
});
