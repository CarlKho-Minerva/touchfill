// A client for the broker's agent socket, used by the CLI and the MCP server.

import net from "node:net";
import { agentSocketPath } from "./config.js";

export class AgentClient {
  static connect(path = agentSocketPath()) {
    return new Promise((resolve, reject) => {
      const sock = net.connect(path);
      sock.once("connect", () => resolve(new AgentClient(sock)));
      sock.once("error", (e) => reject(new Error(
        e.code === "ENOENT" || e.code === "ECONNREFUSED"
          ? "the blindfill broker is not running. Start it with: blindfill daemon"
          : `cannot reach the blindfill broker: ${e.message}`)));
    });
  }

  constructor(sock) {
    this.sock = sock;
    this.next = 1;
    this.pending = new Map();
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          const e = new Error(msg.error.message);
          e.code = msg.error.code;
          p.reject(e);
        } else p.resolve(msg.result);
      }
    });
    sock.on("close", () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("the broker closed the connection")); }
      this.pending.clear();
    });
    sock.on("error", () => {});
  }

  call(method, params = {}, timeoutMs = 15 * 60_000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.sock.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  close() {
    this.sock.end();
  }
}
