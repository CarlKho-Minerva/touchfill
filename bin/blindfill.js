#!/usr/bin/env node
// blindfill command line. Every command talks to the running broker; none of them can approve
// anything. Approval only happens in the operating system's own prompt on your computer.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { AgentClient } from "../src/agent-client.js";
import { AuditLog } from "../src/audit.js";
import { blindfillHome, ensureHome, loadConfig } from "../src/config.js";
import { platformApprover } from "../src/approvers/index.js";

const HELP = `blindfill: let an AI agent sign in with your saved logins without ever seeing them.

  blindfill daemon                       run the broker (approval by Touch ID / Windows Hello)
  blindfill status [--deep]              broker, adapters, extension
  blindfill doctor                       status, plus whether this computer can show the approval prompt
  blindfill request <site> --reason <text> [--tab <url>] [--agent <name>]
                                         ask for a login; you approve it on your computer
  blindfill fill <grant> --tab <url> [--item <id>]
                                         the extension fills and submits the login in that tab
  blindfill grants                       what this session may use
  blindfill end                          end the session and drop its grants
  blindfill audit [--tail N] [--verify]  the audit log
  blindfill install-launchd              macOS: start the broker at login (so Touch ID can prompt)

Sessions: "request" opens one and prints it. Keep it for later commands with
  export BLINDFILL_SESSION=<session>      (or pass --session <session>)
Add --json to any command for machine-readable output.`;

function parseArgs(argv) {
  const pos = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (["json", "deep", "verify", "help"].includes(k)) o[k] = true;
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
    const path = join(blindfillHome(), "audit.jsonl");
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
    const plist = join(dir, "com.blindfill.broker.plist");
    const node = process.execPath;
    const script = fileURLToPath(new URL("./blindfilld.js", import.meta.url));
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.blindfill.broker</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${script}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>SoftResourceLimits</key><dict><key>Core</key><integer>0</integer></dict>
  <key>HardResourceLimits</key><dict><key>Core</key><integer>0</integer></dict>
  <key>StandardErrorPath</key><string>${join(ensureHome(), "broker.log")}</string>
</dict></plist>
`);
    console.log(`wrote ${plist}\nload it with: launchctl bootstrap gui/$(id -u) ${plist}`);
    return 0;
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

    let session = o.session || process.env.BLINDFILL_SESSION;
    if (cmd === "request") {
      const site = pos[0];
      if (!site) { console.error("usage: blindfill request <site> --reason <text>"); return 2; }
      let opened = null;
      if (!session) {
        opened = await client.call("session.open", { agent: o.agent || "blindfill-cli" });
        session = opened.session;
      }
      const r = await client.call("login.request", { session, site, reason: o.reason || "", tabUrl: o.tab });
      show(o, { ...r, session: opened ? session : undefined }, (x) => [
        x.status === "approved" ? `approved: grant ${x.grant} until ${x.expiresAt}` : `${x.status}${x.detail ? `: ${x.detail}` : ""}`,
        ...(x.items || []).map(itemLine),
        opened ? `\nsession (keep it for fill): export BLINDFILL_SESSION=${session}` : "",
      ].filter(Boolean).join("\n"));
      return r.status === "approved" ? 0 : 1;
    }
    if (!session) { console.error("no session: run `blindfill request` first, or set BLINDFILL_SESSION"); return 2; }
    if (cmd === "fill") {
      if (!pos[0] || !o.tab) { console.error("usage: blindfill fill <grant> --tab <url> [--item <id>]"); return 2; }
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
    console.error(`blindfill: ${e.message}`);
    return 1;
  } finally {
    client.close();
  }
}

main().then((code) => { if (code !== null) process.exitCode = code; }, (e) => { console.error(`blindfill: ${e.message}`); process.exitCode = 1; });
