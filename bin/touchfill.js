#!/usr/bin/env node
// touchfill command line. Every command talks to the running broker; none of them can approve
// anything. Approval only happens in the operating system's own prompt on your computer.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { AgentClient } from "../src/agent-client.js";
import { AuditLog } from "../src/audit.js";
import { touchfillHome, ensureHome, loadConfig } from "../src/config.js";
import { platformApprover } from "../src/approvers/index.js";

const HELP = `touchfill: let an AI agent sign in with your saved logins without ever seeing the passwords.

  touchfill daemon                       run the broker (approval by Touch ID / Windows Hello)
  touchfill status [--deep]              broker, adapters, extension
  touchfill doctor                       status, plus whether this computer can show the approval prompt
  touchfill request <site> --reason <text> [--tab <url>] [--agent <name>]
                                         ask for a login; you approve it on your computer
  touchfill fill <grant> --tab <url> [--item <id>]
                                         the extension fills and submits the login in that tab
  touchfill grants                       what this session may use
  touchfill end                          end the session and drop its grants
  touchfill audit [--tail N] [--verify]  the audit log
  touchfill install-launchd              macOS: start the broker at login (so Touch ID can prompt)
  touchfill setup proton [--vault <name>] [--expiration 1m] [--name touchfill] [--renew] [--token-file]
                                         make touchfill's own Proton Pass agent from your pass-cli
                                         session; its token goes in the Mac keychain, or a private file

Sessions: "request" opens one and prints it. Keep it for later commands with
  export TOUCHFILL_SESSION=<session>      (or pass --session <session>)
Add --json to any command for machine-readable output.`;

function parseArgs(argv) {
  const pos = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (["json", "deep", "verify", "help", "renew", "token-file"].includes(k)) o[k] = true;
      else o[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, o };
}

function show(o, data, human) {
  if (o.json) console.log(JSON.stringify(data, null, 2));
  else console.log(human(data));
}

const itemLine = (it) => `  ${it.id}  ${it.title}  (${it.username || "no username"})  ${it.sites.join(", ")}${it.hasTotp ? "  [2FA]" : ""}`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, o } = parseArgs(rest);
  if (!cmd || cmd === "help" || cmd === "--help" || o.help) { console.log(HELP); return 0; }

  if (cmd === "daemon") {
    const { runDaemon } = await import("../src/run-daemon.js");
    await runDaemon();
    return null; // keep running
  }

  if (cmd === "audit") {
    const path = join(touchfillHome(), "audit.jsonl");
    if (o.verify) {
      const v = AuditLog.verify(path);
      show(o, v, (x) => x.ok ? `audit log intact: ${x.entries} entries` : `audit log BROKEN at line ${x.brokenAt}: ${x.why}`);
      return v.ok ? 0 : 1;
    }
    const entries = new AuditLog(path).tail(Number(o.tail) || 20);
    show(o, entries, (es) => es.map((e) => `${e.ts}  ${e.event}  ${[e.agent, e.site, e.decision, e.outcome, e.reason && `"${e.reason}"`].filter(Boolean).join("  ")}`).join("\n") || "(empty)");
    return 0;
  }

  if (cmd === "install-launchd") {
    if (process.platform !== "darwin") { console.error("install-launchd is for macOS"); return 2; }
    const dir = join(homedir(), "Library", "LaunchAgents");
    mkdirSync(dir, { recursive: true });
    const plist = join(dir, "com.touchfill.broker.plist");
    const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const node = process.execPath;
    const script = fileURLToPath(new URL("./touchfilld.js", import.meta.url));
    // launchd starts jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin, where Homebrew's pass-cli,
    // keepassxc-cli, bw and op are not. Give the broker the PATH (and touchfill home) of the shell
    // that installed it, so it finds the same tools you do.
    const env = { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin" };
    if (process.env.TOUCHFILL_HOME) env.TOUCHFILL_HOME = process.env.TOUCHFILL_HOME;
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.touchfill.broker</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string></array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>SoftResourceLimits</key><dict><key>Core</key><integer>0</integer></dict>
  <key>HardResourceLimits</key><dict><key>Core</key><integer>0</integer></dict>
  <key>StandardErrorPath</key><string>${xml(join(ensureHome(), "broker.log"))}</string>
</dict></plist>
`);
    console.log(`wrote ${plist}\nload it with: launchctl bootstrap gui/$(id -u) ${plist}`);
    return 0;
  }

  if (cmd === "setup") {
    if (pos[0] !== "proton") { console.error("usage: touchfill setup proton [--vault <name>] [--expiration 1m] [--name touchfill] [--renew] [--token-file]"); return 2; }
    const { setupProton } = await import("../src/setup-proton.js");
    let r;
    try {
      r = await setupProton({ vault: o.vault || "Personal", expiration: o.expiration || "1m", name: o.name || "touchfill", renew: !!o.renew, ...(o["token-file"] ? { store: "file" } : {}) });
    } catch (e) { console.error(e.message); return 1; }
    show(o, r, (x) => [
      `${x.renewed ? "Renewed" : "Made"} the Proton Pass agent "${x.name}" with access to vault ${x.vault}, for ${x.expiration}. Renew it before then with: touchfill setup proton --renew --name ${x.name}`,
      `Its token is in ${x.where}, which only you can read. It was not printed anywhere.`,
      x.logins === null ? `The agent logged in, but listing its logins failed: ${x.listProblem}` : `The agent is logged in and can see ${x.logins} logins.`,
      `config.json now uses it: ${x.configPath}. Restart the broker to pick it up.`,
      `Proton keeps a record of every read the agent makes: pass-cli agent monitor ${x.name}`,
    ].join("\n"));
    return r.logins === null ? 1 : 0;
  }

  if (cmd === "doctor") {
    const config = loadConfig(ensureHome());
    const probe = await platformApprover(config).probe();
    console.log(`approval prompt: ${probe.available ? "available" : "NOT available"}${probe.detail ? ` (${probe.detail})` : ""}`);
  }

  let client;
  try { client = await AgentClient.connect(); } catch (e) { console.error(e.message); return 3; }
  try {
    if (cmd === "status" || cmd === "doctor") {
      const s = await client.call("status", { deep: cmd === "doctor" || !!o.deep });
      show(o, s, (x) => [
        `broker ${x.version}, approval by ${x.approver}`,
        `extension: ${x.extension.connected} connected, ${x.extension.paired} paired${x.extension.waitingToPair ? `, ${x.extension.waitingToPair} waiting to pair` : ""} (port ${x.extension.port})`,
        `adapters: ${x.adapters.map((a) => a.name + (a.ok === undefined ? "" : a.ok ? " ok" : ` FAILING (${a.detail})`)).join(", ") || "none configured"}`,
        `sessions: ${x.sessions}, grants: ${x.grants}`,
      ].join("\n"));
      return 0;
    }

    let session = o.session || process.env.TOUCHFILL_SESSION;
    if (cmd === "request") {
      const site = pos[0];
      if (!site) { console.error("usage: touchfill request <site> --reason <text>"); return 2; }
      let opened = null;
      if (!session) {
        opened = await client.call("session.open", { agent: o.agent || "touchfill-cli" });
        session = opened.session;
      }
      const r = await client.call("login.request", { session, site, reason: o.reason || "", tabUrl: o.tab });
      show(o, { ...r, session: opened ? session : undefined }, (x) => [
        x.status === "approved" ? `approved: grant ${x.grant} until ${x.expiresAt}` : `${x.status}${x.detail ? `: ${x.detail}` : ""}`,
        ...(x.items || []).map(itemLine),
        opened ? `\nsession (keep it for fill): export TOUCHFILL_SESSION=${session}` : "",
      ].filter(Boolean).join("\n"));
      return r.status === "approved" ? 0 : 1;
    }
    if (!session) { console.error("no session: run `touchfill request` first, or set TOUCHFILL_SESSION"); return 2; }
    if (cmd === "fill") {
      if (!pos[0] || !o.tab) { console.error("usage: touchfill fill <grant> --tab <url> [--item <id>]"); return 2; }
      const r = await client.call("login.fill", { session, grant: pos[0], item: o.item, tabUrl: o.tab });
      show(o, r, (x) => `${x.ok ? "signed in" : `not signed in (${x.outcome})`}: ${x.detail}`);
      return r.ok ? 0 : 1;
    }
    if (cmd === "grants") {
      const r = await client.call("grants.list", { session });
      show(o, r, (x) => x.grants.length ? x.grants.map((g) => `${g.grant}  ${g.site}  until ${g.expiresAt}\n${g.items.map(itemLine).join("\n")}`).join("\n") : "no grants");
      return 0;
    }
    if (cmd === "end") {
      const r = await client.call("session.end", { session });
      show(o, r, () => "session ended; its grants are gone");
      return 0;
    }
    console.error(`unknown command ${cmd}\n\n${HELP}`);
    return 2;
  } catch (e) {
    console.error(`touchfill: ${e.message}`);
    return 1;
  } finally {
    client.close();
  }
}

main().then((code) => { if (code !== null) process.exitCode = code; }, (e) => { console.error(`touchfill: ${e.message}`); process.exitCode = 1; });
