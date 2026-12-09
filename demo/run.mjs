// DEMO ONLY. Start a live touchfill demo in one terminal window:
//   - the North Pole Workshop site on http://127.0.0.1:4600
//   - a touchfill broker reading the demo KeePassXC vault (TOUCHFILL_HOME=<home>/broker) and asking
//     with Touch ID like the real one; it's the shipped bin/touchfilld.js with no demo switches
// The browser is your own Chromium-based browser with the touchfill extension loaded (see
// demo/README.md). If you'd rather keep the demo out of your everyday browser, --chromium opens a
// separate Chromium window with the extension and a DevTools port on 127.0.0.1:9333 instead.
// Run it from Terminal on the Mac itself: Touch ID prompts only reach a process in your login session.
// Ctrl-C stops everything it started.
//
//   node demo/run.mjs [--home ~/.touchfill-demo] [--browser-cdp http://127.0.0.1:9222] [--chromium [--cdp-port 9333]]

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startWorkshop, demoHome, DEMO_PORT } from "./site.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXT = join(ROOT, "extension");
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const home = demoHome(arg("--home"));
const ownChromium = process.argv.includes("--chromium");
const cdpPort = Number(arg("--cdp-port", 9333));
const brokerHome = join(home, "broker");

if (!existsSync(join(home, "site.json")) || !existsSync(join(brokerHome, "config.json"))) {
  console.error(`No demo in ${home}. Run: node demo/setup.mjs`);
  process.exit(1);
}

const stops = [];
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const s of stops.reverse()) { try { await s(); } catch { /* keep stopping the rest */ } }
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

try {
  const site = await startWorkshop({ home, port: DEMO_PORT });
  stops.push(() => site.close());

  const broker = spawn(process.execPath, [join(ROOT, "bin", "touchfilld.js")], {
    env: { ...process.env, TOUCHFILL_HOME: brokerHome }, stdio: ["ignore", "inherit", "inherit"],
  });
  stops.push(() => new Promise((r) => { if (broker.exitCode !== null) return r(); broker.once("exit", r); broker.kill("SIGTERM"); }));
  broker.once("exit", (c) => { if (!stopping) { console.error(`The broker stopped (exit ${c}). Is another touchfill broker already running?`); stop(1); } });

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

  console.log(`
touchfill demo is running.
  Site:    ${site.origin}/login
  Broker:  TOUCHFILL_HOME=${brokerHome}
${ownChromium ? "  Browser: a separate Chromium window with the extension\n" : `
In your browser, once: open its extensions page (dia://extensions or chrome://extensions), turn on
Developer mode, choose Load unpacked and pick ${EXT}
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
