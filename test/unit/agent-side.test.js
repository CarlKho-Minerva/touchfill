// What an agent can reach is the MCP server and the CLI. Plant canary secrets in the vault, drive
// both through a full approve and fill, and check every byte they printed.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { startDaemon } from "../../src/daemon.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { MemoryAdapter } from "../helpers/memory-adapter.js";
import { tempHome, rmrf, canary, assertNoLeak, readTree, testConfig } from "../helpers/util.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
let home, daemon, secrets, approver;

before(async () => {
  home = tempHome();
  secrets = [canary("MCP"), canary("CLI"), "735102"];
  approver = new FakeApprover();
  const adapter = new MemoryAdapter({ items: [
    { id: "a1", title: "Example", username: "agent-test@example.com", password: secrets[0], urls: ["https://example.com"], totp: secrets[2] },
    { id: "a2", title: "Example 2", username: "second@example.com", password: secrets[1], urls: ["https://example.com"] },
  ] });
  daemon = await startDaemon({ approver, home, config: testConfig(home), adapters: [adapter], port: 0 });
});

after(async () => { await daemon.close(); rmrf(home); });

function runProc(args, { input = null, env = {} } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env: { ...process.env, TOUCHFILL_HOME: home, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}

test("MCP: initialize, list tools, request and use a login, end the task; no secret in any output", async () => {
  const msgs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "test-agent" }, capabilities: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "request_login", arguments: { site: "example.com", reason: "read my dashboard" } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_grants", arguments: {} } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fill_login", arguments: { grant_id: "grant_nope", tab_url: "https://example.com/login" } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "touchfill_status", arguments: {} } },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "end_task", arguments: {} } },
  ];
  // Feed the lines one at a time so each call finishes before the next one starts.
  const p = spawn(process.execPath, [join(root, "bin", "touchfill-mcp.js")], { env: { ...process.env, TOUCHFILL_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const replies = [];
  p.stdout.on("data", (d) => {
    out += d;
    const lines = out.split("\n");
    out = lines.pop();
    for (const l of lines) if (l.trim()) replies.push(JSON.parse(l));
  });
  let all = "";
  for (const m of msgs) {
    const want = replies.length + (m.id ? 1 : 0);
    p.stdin.write(JSON.stringify(m) + "\n");
    for (let i = 0; i < 200 && replies.length < want; i++) await new Promise((r) => setTimeout(r, 25));
  }
  p.stdin.end();
  await new Promise((r) => p.on("close", r));
  all = JSON.stringify(replies) + out + err;

  const byId = Object.fromEntries(replies.map((r) => [r.id, r]));
  assert.equal(byId[1].result.serverInfo.name, "touchfill");
  assert.deepEqual(byId[2].result.tools.map((t) => t.name), ["request_login", "fill_login", "list_grants", "end_task", "touchfill_status"]);
  const req = JSON.parse(byId[3].result.content[0].text);
  assert.equal(req.status, "approved");
  assert.equal(req.items[0].username, "agent-test@example.com");
  assert.equal(JSON.parse(byId[4].result.content[0].text).grants.length, 1);
  assert.equal(byId[5].result.isError, true);
  assert.equal(JSON.parse(byId[7].result.content[0].text).ended, true);
  assert.equal(approver.seen.at(-1).agent, "test-agent", "the client's own name, shown as its claim");
  assertNoLeak(all, secrets, "MCP output");
});

test("MCP: when the agent disconnects, its grants are gone", async () => {
  const before = daemon.broker.grants.size;
  const r = await runProc([join(root, "bin", "touchfill-mcp.js")], { input: [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "x" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "request_login", arguments: { site: "example.com", reason: "x" } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n" });
  assertNoLeak(r.out + r.err, secrets, "MCP output");
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(daemon.broker.grants.size, before);
});

test("CLI: request, grants, fill refused without the extension, end; no secret in any output", async () => {
  const cli = join(root, "bin", "touchfill.js");
  const r1 = await runProc([cli, "request", "example.com", "--reason", "cli test", "--agent", "cli-test", "--json"]);
  assert.equal(r1.code, 0, r1.err);
  const j = JSON.parse(r1.out);
  assert.equal(j.status, "approved");
  const env = { TOUCHFILL_SESSION: j.session };
  const r2 = await runProc([cli, "grants"], { env });
  assert.match(r2.out, /agent-test@example.com/);
  const r3 = await runProc([cli, "fill", j.grant, "--tab", "https://example.com/login"], { env });
  assert.notEqual(r3.code, 0);
  assert.match(r3.err, /extension is not connected/);
  const r4 = await runProc([cli, "audit", "--verify"]);
  assert.match(r4.out, /intact/);
  const r5 = await runProc([cli, "end"], { env });
  assert.equal(r5.code, 0);
  const r6 = await runProc([cli, "grants"], { env });
  assert.notEqual(r6.code, 0);
  assertNoLeak([r1, r2, r3, r4, r5, r6].map((r) => r.out + r.err).join("\n"), secrets, "CLI output");
});

test("nothing the broker wrote to disk holds a secret", () => {
  for (const f of readTree(home)) assertNoLeak(f.text, secrets, f.path);
  assert.ok(readFileSync(join(home, "audit.jsonl"), "utf8").includes("session.open"));
});
