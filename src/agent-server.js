// The agent side of the broker: JSON lines over a Unix socket (macOS, Linux) or a named pipe
// (Windows). The MCP server and the CLI talk to the broker through it. Nothing that crosses it ever
// holds a secret, by construction: the broker has no method that returns one.

import net from "node:net";
import { existsSync, unlinkSync, chmodSync } from "node:fs";
import { BrokerError } from "./broker.js";

const MAX_LINE = 64 * 1024;

export class AgentServer {
  constructor({ broker, audit, path }) {
    this.broker = broker;
    this.audit = audit;
    this.path = path;
    this.next = 1;
  }

  async start() {
    if (process.platform !== "win32" && existsSync(this.path)) {
      const alive = await new Promise((resolve) => {
        const c = net.connect(this.path);
        c.once("connect", () => { c.destroy(); resolve(true); });
        c.once("error", () => resolve(false));
      });
      if (alive) throw new Error(`another blindfill broker is already running (${this.path})`);
      unlinkSync(this.path);
    }
    this.server = net.createServer((sock) => this.#accept(sock));
    await new Promise((resolve, reject) => {
      this.server.once("error", (e) => reject(e.code === "EADDRINUSE" ? new Error("another blindfill broker is already running") : e));
      this.server.listen(this.path, resolve);
    });
    if (process.platform !== "win32") chmodSync(this.path, 0o600);
    return this;
  }

  close() {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  #accept(sock) {
    const connId = `conn${this.next++}`;
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > MAX_LINE * 4) { sock.destroy(); return; }
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        if (line.length > MAX_LINE) { this.#send(sock, { id: null, error: { code: "bad_request", message: "request too large" } }); continue; }
        let msg;
        try { msg = JSON.parse(line); } catch { this.#send(sock, { id: null, error: { code: "bad_request", message: "not JSON" } }); continue; }
        this.#handle(connId, msg).then((result) => this.#send(sock, { id: msg.id ?? null, result }), (e) => this.#send(sock, {
          id: msg.id ?? null,
          error: { code: e instanceof BrokerError ? e.code : "error", message: String(e.message || e).slice(0, 300) },
        }));
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => this.broker.endBound(connId, "the agent disconnected"));
  }

  #send(sock, obj) {
    if (!sock.destroyed) sock.write(JSON.stringify(obj) + "\n");
  }

  async #handle(connId, { method, params = {} }) {
    const p = params && typeof params === "object" ? params : {};
    switch (method) {
      case "session.open": return this.broker.openSession({ agent: p.agent, minutes: p.minutes, boundTo: p.bind ? connId : null });
      case "session.end": return this.broker.endSession(p.session);
      case "login.request": return this.broker.requestLogin(p.session, { site: p.site, reason: p.reason, tabUrl: p.tabUrl });
      case "login.fill": return this.broker.fillLogin(p.session, { grant: p.grant, item: p.item, tabUrl: p.tabUrl });
      case "grants.list": return this.broker.listGrants(p.session);
      case "status": return this.broker.status({ deep: !!p.deep });
      case "audit.tail": return { entries: this.audit.tail(Math.min(Math.max(Number(p.n) || 20, 1), 500)) };
      default: throw new BrokerError("bad_request", `unknown method ${String(method).slice(0, 40)}`);
    }
  }
}
