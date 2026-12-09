// The link between the broker and the touchfill browser extension: a WebSocket on 127.0.0.1.
//
// The socket itself is not trusted. Any program on the computer can connect to it, and any program
// could listen on the port while the broker is down. What makes it safe is the pairing:
//   - The first time an extension connects, the broker asks the person (fingerprint prompt) to pair
//     it, and both the prompt and the extension's own settings page show a six-digit code derived
//     from both public keys. A swapped key gives a different code.
//   - After that every command is sealed (extension/lib/seal.js) so only the paired extension can
//     read it, and every reply is sealed back so only the paired extension could have written it.
//   - Each sealed command carries an expiry and a one-time id, so nothing can be replayed later.

import { WebSocketServer } from "ws";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  generateKeyPair, exportPublic, importPrivateJwk, exportPrivateJwk, sealForExtension, openReply, pairingCode, importPublic,
} from "../extension/lib/seal.js";
import { readJson, writeJsonPrivate } from "./config.js";
import { BrokerError } from "./broker.js";
import { plainText } from "./sanitize.js";

const HELLO_TIMEOUT_MS = 10_000;
const PAIR_COOLDOWN_MS = 30_000;

export async function loadBrokerKey(home) {
  const path = join(home, "broker-key.json");
  const saved = readJson(path, null);
  if (saved && saved.privateJwk && saved.publicB64) {
    return { privateKey: await importPrivateJwk(saved.privateJwk), publicB64: saved.publicB64 };
  }
  const kp = await generateKeyPair({ extractable: true });
  const publicB64 = await exportPublic(kp.publicKey);
  writeJsonPrivate(path, { privateJwk: await exportPrivateJwk(kp.privateKey), publicB64, created: new Date().toISOString() });
  return { privateKey: await importPrivateJwk(await exportPrivateJwk(kp.privateKey)), publicB64 };
}

export class ExtLink {
  constructor({ home, port, host = "127.0.0.1", approver, audit, cmdTimeoutMs = 75_000 }) {
    this.home = home;
    this.port = port;
    this.host = host;
    this.approver = approver;
    this.audit = audit;
    this.cmdTimeoutMs = cmdTimeoutMs;
    this.pairedPath = join(home, "paired.json");
    this.paired = readJson(this.pairedPath, []);
    this.conns = new Set();
    this.pending = new Map();
    this.pairing = false;
    this.lastPairAt = 0;
    // Keys whose pairing was declined or went unanswered. While the broker runs it never asks about
    // them again: an extension that keeps reconnecting (a copy in a second browser profile, or a
    // 0.1.2 extension) would otherwise put a new prompt in front of the person every couple of
    // minutes. A new key, from the extension's Pair again or Forget pairing, is asked about as usual.
    // (test/unit/ext-link.test.js)
    this.turnedDown = new Set();
    this.deniedCloseMs = 5_000; // how long a refused extension waits before its socket closes
  }

  async start() {
    this.key = await loadBrokerKey(this.home);
    await new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ host: this.host, port: this.port, maxPayload: 1 << 20 });
      this.wss.once("listening", resolve);
      this.wss.once("error", reject);
    });
    this.port = this.wss.address().port;
    this.wss.on("error", () => {});
    this.wss.on("connection", (ws, req) => this.#accept(ws, req));
    return this;
  }

  async close() {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new BrokerError("no_extension", "broker stopped")); }
    this.pending.clear();
    for (const c of this.conns) c.ws.terminate();
    await new Promise((r) => (this.wss ? this.wss.close(() => r()) : r()));
  }

  isPaired(pub) {
    return this.paired.some((p) => p.pub === pub);
  }

  connected() {
    return [...this.conns].some((c) => c.paired);
  }

  describe() {
    return {
      port: this.port,
      connected: [...this.conns].filter((c) => c.paired).length,
      waitingToPair: [...this.conns].filter((c) => !c.paired).length,
      paired: this.paired.length,
    };
  }

  #accept(ws, req) {
    const origin = String(req.headers.origin || "");
    if (!/^(chrome|moz)-extension:\/\//.test(origin)) {
      ws.close(1008, "browser extensions only");
      return;
    }
    const conn = { ws, origin, pub: null, paired: false, seen: Date.now() };
    this.conns.add(conn);
    const helloTimer = setTimeout(() => { if (!conn.pub) ws.close(1008, "no hello"); }, HELLO_TIMEOUT_MS);
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      conn.seen = Date.now();
      this.#onMessage(conn, msg).catch(() => {});
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.conns.delete(conn);
      for (const [id, p] of this.pending) {
        if (p.conn === conn) { clearTimeout(p.timer); this.pending.delete(id); p.reject(new BrokerError("no_extension", "the extension disconnected")); }
      }
    });
  }

  async #onMessage(conn, msg) {
    if (msg.t === "ping") { conn.ws.send(JSON.stringify({ t: "pong" })); return; }
    if (msg.t === "hello" && !conn.pub) {
      try { await importPublic(msg.pub); } catch { conn.ws.close(1008, "bad key"); return; }
      conn.pub = msg.pub;
      if (this.isPaired(conn.pub)) {
        conn.paired = true;
        conn.ws.send(JSON.stringify({ t: "welcome", broker: this.key.publicB64 }));
        return;
      }
      await this.#pair(conn);
      return;
    }
    if (msg.t === "reply" && typeof msg.id === "string") {
      const p = this.pending.get(msg.id);
      if (!p || p.conn !== conn) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      try {
        const body = await openReply(p.key, msg.env);
        if (body.id !== msg.id) throw new Error("reply id mismatch");
        p.resolve(body);
      } catch {
        p.reject(new BrokerError("bad_reply", "a reply from the extension failed its seal check"));
      }
    }
  }

  async #pair(conn) {
    if (this.turnedDown.has(conn.pub)) {
      conn.ws.send(JSON.stringify({ t: "pair-denied" }));
      setTimeout(() => conn.ws.close(1008, "pairing declined"), this.deniedCloseMs).unref?.();
      return;
    }
    const code = await pairingCode(this.key.publicB64, conn.pub);
    conn.ws.send(JSON.stringify({ t: "pairing", broker: this.key.publicB64 }));
    if (this.pairing || Date.now() - this.lastPairAt < PAIR_COOLDOWN_MS) {
      conn.ws.send(JSON.stringify({ t: "pair-wait", detail: "another pairing was just asked; trying again shortly" }));
      setTimeout(() => conn.ws.close(1013, "try again"), 5_000).unref?.();
      return;
    }
    this.pairing = true;
    this.lastPairAt = Date.now();
    let answer;
    try {
      answer = await this.approver.ask({ kind: "pair", code, origin: plainText(conn.origin, 80), timeoutMs: 120_000 });
    } catch (e) {
      answer = { decision: "error", detail: e.message };
    } finally {
      this.pairing = false;
    }
    const ok = answer && answer.decision === "approve";
    this.audit.append({ event: "pair", decision: ok ? "approve" : String(answer?.decision || "deny"), pairCode: code, approver: this.approver.name });
    if (!ok) {
      this.turnedDown.add(conn.pub);
      if (this.turnedDown.size > 1000) this.turnedDown.delete(this.turnedDown.values().next().value);
      if (conn.ws.readyState === 1) {
        conn.ws.send(JSON.stringify({ t: "pair-denied" }));
        conn.ws.close(1008, "pairing declined");
      }
      return;
    }
    if (!this.isPaired(conn.pub)) {
      this.paired.push({ pub: conn.pub, pairedAt: new Date().toISOString(), origin: plainText(conn.origin, 80) });
      writeJsonPrivate(this.pairedPath, this.paired);
    }
    conn.paired = true;
    if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify({ t: "paired", broker: this.key.publicB64 }));
  }

  async #command(conn, type, body, timeoutMs = this.cmdTimeoutMs) {
    if (!conn.paired || conn.ws.readyState !== 1) throw new BrokerError("no_extension", "the extension is not connected");
    const id = randomBytes(12).toString("base64url");
    const message = { ...body, id, type, exp: Date.now() + 30_000 };
    const { envelope, key } = await sealForExtension({ brokerPrivate: this.key.privateKey, extPubB64: conn.pub, message });
    // The plaintext object may hold a secret; drop the fields now that it is sealed.
    for (const k of Object.keys(message)) message[k] = null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrokerError("timeout", `the extension did not answer ${type} in time`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { conn, key, resolve, reject, timer });
      conn.ws.send(JSON.stringify({ t: "cmd", id, env: envelope }));
    });
  }

  /** Find the tab the agent means. Exactly one tab must fit. */
  async resolveTab(sessionId, url) {
    const live = [...this.conns].filter((c) => c.paired);
    if (!live.length) throw new BrokerError("no_extension", "the touchfill browser extension is not connected");
    const answers = await Promise.all(live.map((c) => this.#command(c, "tab.resolve", { url, sessionId }, 8_000).then((r) => ({ c, r }), () => null)));
    const hits = answers.filter((a) => a && a.r && a.r.found);
    if (answers.every((a) => !a)) {
      throw new BrokerError("no_extension", "the touchfill browser extension did not answer; reload it, or open its settings page to check the pairing");
    }
    if (!hits.length) {
      const amb = answers.find((a) => a && a.r && a.r.ambiguous);
      throw new BrokerError("no_tab", amb ? `${amb.r.ambiguous} tabs show that page; close the extras or bring the right one to the front` : "no open tab shows that page");
    }
    if (hits.length > 1) throw new BrokerError("no_tab", "more than one browser shows that page");
    return { conn: hits[0].c, tabId: hits[0].r.tabId, url: hits[0].r.url };
  }

  async fill(tab, { sessionId, hosts, username, password, totp }) {
    const r = await this.#command(tab.conn, "fill", { tabId: tab.tabId, sessionId, hosts, username, password, totp });
    return {
      ok: !!r.ok, outcome: String(r.outcome || (r.ok ? "signed_in" : "failed")), detail: String(r.detail || ""),
      steps: Number(r.steps) || 0, url: typeof r.url === "string" ? r.url : "",
    };
  }

  async agenticOn(sessionId, url) {
    const tab = await this.resolveTab(sessionId, url);
    await this.#command(tab.conn, "agentic.on", { tabId: tab.tabId, sessionId }, 8_000);
  }

  agenticOff(sessionId) {
    for (const c of this.conns) {
      if (c.paired) this.#command(c, "agentic.off", { sessionId }, 8_000).catch(() => {});
    }
  }
}

export function pairedExists(home) {
  return existsSync(join(home, "paired.json"));
}
