// DEMO ONLY. Start a live touchfill demo in one terminal window.
//
// Proton Pass (what `node demo/setup.mjs` makes by default): starts the North Pole Workshop site on
// http://127.0.0.1:4600 and uses the touchfill broker you already run (`touchfill install-launchd`),
// which reads the demo login from Proton Pass and asks with Touch ID.
//   --backup   if Proton Pass is unreachable on the day: adds the KeePassXC copy of the demo login to
//              that broker for as long as this runs, restarts the broker (it keeps its key, so the
//              extension stays paired), and takes it out again on Ctrl-C.
//
// KeePassXC (`node demo/setup.mjs --backend keepassxc`): also starts a separate broker that reads the
// throwaway vault (TOUCHFILL_HOME=<home>/broker). It is the shipped bin/touchfilld.js with no demo
// switches, and it needs port 47017, so stop a real broker first.
//
// The browser is your own Chromium-based browser with the touchfill extension loaded (see
// demo/README.md). --chromium opens a separate Chromium window with the extension and a DevTools port
// on 127.0.0.1:9333 instead. Run this from Terminal on the Mac itself: Touch ID prompts only reach a
// process in your login session. Ctrl-C stops everything it started.
//
//   node demo/run.mjs [--home ~/.touchfill-demo] [--backup] [--browser-cdp http://127.0.0.1:9222] [--chromium [--cdp-port 9333]]

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startWorkshop, demoHome, DEMO_PORT } from "./site.mjs";
import { BACKUP_ADAPTER } from "./setup.mjs";
import { agentSocketPath, readJson, writeJsonPrivate } from "../src/config.js";
import { AgentClient } from "../src/agent-client.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXT = join(ROOT, "extension");
const LABEL = "com.touchfill.broker";
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const home = demoHome(arg("--home"));
const ownChromium = process.argv.includes("--chromium");
const wantBackup = process.argv.includes("--backup");
const cdpPort = Number(arg("--cdp-port", 9333));

// demo.json says which backend setup made; a demo folder from before it existed is KeePassXC.
const demo = existsSync(join(home, "demo.json")) ? readJson(join(home, "demo.json"), null)
  : existsSync(join(home, "broker", "config.json")) ? { backend: "keepassxc", brokerHome: join(home, "broker") } : null;
if (!demo || !existsSync(join(home, "site.json"))) {
  console.error(`No demo in ${home}. Run: node demo/setup.mjs`);
  process.exit(1);
}
const brokerHome = demo.brokerHome;
const proton = demo.backend === "proton";
if (wantBackup && !proton) {
  console.error("--backup is for the Proton Pass demo; the KeePassXC demo already reads KeePassXC.");
  process.exit(1);
}

const stops = [];
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const s of stops.reverse()) { try { await s(); } catch (e) { console.error(`demo: while stopping: ${e.message}`); } }
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

/** Ask the running broker for its status; null if nothing answers on its socket. */
async function brokerStatus() {
  let c;
  try {
    c = await AgentClient.connect(agentSocketPath(brokerHome));
    return await c.call("status", {});
  } catch {
    return null;
  } finally {
    c?.close();
  }
}

/** Restart the broker that launchd runs, so it reads its config again. It keeps its key and pairing. */
async function restartBroker() {
  if (process.platform !== "darwin") throw new Error("restarting the broker by itself needs macOS launchd; restart it yourself and run this again");
  const r = spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/${LABEL}`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`launchctl could not restart ${LABEL} (${(r.stderr || "").trim() || `exit ${r.status}`}). Was the broker installed with touchfill install-launchd?`);
  for (let i = 0; i < 40; i++) {
    await new Promise((res) => setTimeout(res, 250));
    if (await brokerStatus()) return;
  }
  throw new Error("the broker did not come back after the restart; check ~/.touchfill/broker.log");
}

/** Put the KeePassXC backup adapter in the broker's config (on = true) or take it out. */
function setBackup(on) {
  const path = join(brokerHome, "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  const rest = (cfg.adapters || []).filter((a) => a && a.name !== BACKUP_ADAPTER);
  const next = on ? [...rest, JSON.parse(readFileSync(join(home, "backup-adapter.json"), "utf8"))] : rest;
  // Compare contents, not counts: a backup left by an older setup must be replaced by the current one.
  const changed = JSON.stringify(next) !== JSON.stringify(cfg.adapters || []);
  if (changed) writeJsonPrivate(path, { ...cfg, adapters: next });
  return changed;
}

try {
  const site = await startWorkshop({ home, port: demo.port || DEMO_PORT });
  stops.push(() => site.close());

  if (proton) {
    // A backup left in by a run that crashed comes out first, so Proton Pass is what the broker reads.
    if (!wantBackup && setBackup(false)) await restartBroker();
    const st = await brokerStatus();
    if (!st) throw new Error(`no touchfill broker is answering in ${brokerHome}. Start it with: touchfill install-launchd (or touchfill daemon in another terminal)`);
    if (wantBackup) {
      if (!existsSync(join(home, "backup-adapter.json"))) throw new Error("there is no KeePassXC backup; install KeePassXC and run node demo/setup.mjs --force");
      setBackup(true);
      stops.push(async () => { if (setBackup(false)) await restartBroker(); });
      await restartBroker();
    }
  } else {
    const broker = spawn(process.execPath, [join(ROOT, "bin", "touchfilld.js")], {
      env: { ...process.env, TOUCHFILL_HOME: brokerHome }, stdio: ["ignore", "inherit", "inherit"],
    });
    stops.push(() => new Promise((r) => { if (broker.exitCode !== null) return r(); broker.once("exit", r); broker.kill("SIGTERM"); }));
    broker.once("exit", (c) => { if (!stopping) { console.error(`The broker stopped (exit ${c}). Is another touchfill broker already running?`); stop(1); } });
  }

  // The agent drives the browser through a browser MCP server over this DevTools address.
  let cdp = arg("--browser-cdp", "http://127.0.0.1:9222");
  if (ownChromium) {
    const { chromium } = await import("playwright");
    const profile = join(home, "browser");
    const ctx = await chromium.launchPersistentContext(profile, {
      channel: "chromium", headless: false, viewport: null,
      args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--remote-debugging-port=${cdpPort}`, "--remote-debugging-address=127.0.0.1"],
    });
    stops.push(() => ctx.close());
    ctx.on("close", () => stop(0));
    const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
    await (ctx.pages()[0] || (await ctx.newPage())).goto(`${site.origin}/login`);
    await (await ctx.newPage()).goto(`chrome-extension://${new URL(sw.url()).host}/options.html`);
    cdp = `http://127.0.0.1:${cdpPort}`;
  }

  const source = proton
    ? `Proton Pass, vault "${demo.vault}"${wantBackup ? ", plus the KeePassXC backup until Ctrl-C" : ""}`
    : "the demo KeePassXC vault";
  console.log(`
touchfill demo is running.
  Site:    ${site.origin}/login
  Logins:  ${source}
  Broker:  TOUCHFILL_HOME=${brokerHome}${proton ? " (your own broker)" : ""}
${ownChromium ? "  Browser: a separate Chromium window with the extension\n" : `
If the touchfill extension isn't in your browser yet: open its extensions page (dia://extensions or
chrome://extensions), turn on Developer mode, choose Load unpacked and pick ${EXT}
`}
Pair once: the extension's options page shows a six-digit code and Touch ID asks you to approve
pairing with the same code. Approve only if they match. The pairing is kept for next time.

Connect Claude Code once (in another terminal):
  claude mcp add touchfill-demo -e TOUCHFILL_HOME=${brokerHome} -- node ${join(ROOT, "bin", "touchfill-mcp.js")}
  claude mcp add workshop-browser -- npx -y @playwright/mcp@latest --cdp-endpoint ${cdp}${ownChromium ? "" : `
  (your browser has to be listening for DevTools there; pass --browser-cdp if it isn't on 9222)`}

Then ask it: Sign in to the North Pole Workshop at ${site.origin}/login and tell me who has admin access.

Ctrl-C here stops what this started.`);
} catch (e) {
  console.error(`demo: ${e.message}`);
  await stop(1);
}
