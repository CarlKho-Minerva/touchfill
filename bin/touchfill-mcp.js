#!/usr/bin/env node
// touchfill's MCP server (stdio). Add it to any MCP-capable agent:
//   claude mcp add touchfill -- npx touchfill-mcp
// It opens one broker session per connection; the session and every grant in it end when the agent
// disconnects. None of its tools can return a password or a one-time code.

import { createInterface } from "node:readline";
import { AgentClient } from "../src/agent-client.js";
import { VERSION } from "../src/broker.js";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const TOOLS = [
  {
    name: "request_login",
    description: "Ask the person to let you sign in to a website with one of their saved logins. They approve or deny it on their computer with their fingerprint; this call waits for that. You get back the login's title, username and saved websites, never the password. Then call fill_login.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string", description: "The website, e.g. github.com or https://github.com/login" },
        reason: { type: "string", description: "One short sentence the person will read: what you are trying to do." },
        tab_url: { type: "string", description: "The address of the browser tab you will sign in on, if it is already open." },
      },
      required: ["site", "reason"],
    },
  },
  {
    name: "fill_login",
    description: "Have the touchfill browser extension fill an approved login into the tab and submit it. Do not read or screenshot the page while this runs; when it returns, the password has already left the page. Returns whether the sign-in went through.",
    inputSchema: {
      type: "object",
      properties: {
        grant_id: { type: "string", description: "From request_login." },
        item_id: { type: "string", description: "Which approved login, if the grant holds more than one." },
        tab_url: { type: "string", description: "The current address of the tab with the sign-in form." },
      },
      required: ["grant_id", "tab_url"],
    },
  },
  {
    name: "list_grants",
    description: "Which logins you may use in this session, and until when.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "end_task",
    description: "Say the task is done. Every login granted in this session stops working at once.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "touchfill_status",
    description: "Whether the touchfill broker, its browser extension and the password manager are ready.",
    inputSchema: { type: "object", properties: {} },
  },
];

let client = null;
let session = null;
let agentName = "mcp-agent";

async function broker() {
  if (!client) {
    client = await AgentClient.connect();
    client.sock.on("close", () => { client = null; session = null; });
  }
  return client;
}

async function ensureSession() {
  const c = await broker();
  if (!session) session = (await c.call("session.open", { agent: agentName, bind: true })).session;
  return { c, session };
}

async function callTool(name, args = {}) {
  if (name === "touchfill_status") return (await broker()).call("status", { deep: true });
  if (name === "end_task") {
    if (!session) return { ended: true };
    const r = await (await broker()).call("session.end", { session });
    session = null;
    return r;
  }
  const { c, session: s } = await ensureSession();
  if (name === "request_login") return c.call("login.request", { session: s, site: args.site, reason: args.reason, tabUrl: args.tab_url });
  if (name === "fill_login") return c.call("login.fill", { session: s, grant: args.grant_id, item: args.item_id, tabUrl: args.tab_url });
  if (name === "list_grants") return c.call("grants.list", { session: s });
  throw new Error(`unknown tool ${name}`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return; // a notification
  try {
    if (method === "initialize") {
      agentName = String(params?.clientInfo?.name || "mcp-agent").slice(0, 40);
      const asked = params?.protocolVersion;
      send({ jsonrpc: "2.0", id, result: {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "touchfill", version: VERSION },
        instructions: "Use request_login, then fill_login, to sign in to websites with the person's saved logins. You never receive passwords. Call end_task when you are done.",
      } });
      return;
    }
    if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); return; }
    if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOLS } }); return; }
    if (method === "tools/call") {
      try {
        const out = await callTool(params.name, params.arguments || {});
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], isError: false } });
      } catch (e) {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `touchfill: ${e.message}` }], isError: true } });
      }
      return;
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (e) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e).slice(0, 300) } });
  }
}

process.on("uncaughtException", (e) => { process.stderr.write(`touchfill-mcp: ${e && e.message}\n`); });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); return; }
  handle(msg);
});
rl.on("close", () => { if (client) client.close(); process.exit(0); });
