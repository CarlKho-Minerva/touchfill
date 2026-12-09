// The broker: the one place where an agent's request, a person's approval, the password manager and
// the browser extension meet.
//
// What an agent can get from it: the title, username and saved websites of logins a person approved
// for its session, and whether a fill worked. What it can never get: a password or a one-time code.
// Secrets are read from the password manager only at the moment of a fill, sealed for the paired
// browser extension in the same breath, and never stored, logged or returned.

import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { parseSite, hostOf, pageAllowed, siteMatches, matchingHosts } from "./match.js";
import { plainText, agentLabel, plainId, safeUsername } from "./sanitize.js";

export const VERSION = "0.1.1";

export class BrokerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const sha = (s) => createHash("sha256").update(s).digest();
const newId = (prefix) => `${prefix}_${randomBytes(9).toString("base64url")}`;

/** Remove any of `secrets` from `text`, for error messages that might echo a value back. */
export function redact(text, secrets) {
  let s = String(text ?? "");
  for (const v of secrets || []) {
    if (typeof v === "string" && v.length >= 3) s = s.split(v).join("[hidden]");
  }
  return s;
}

export class Broker {
  /**
   * @param {object} o
   * @param {{ask: Function, name: string}} o.approver  decides every request; there is no default
   * @param {Array} o.adapters  password-manager adapters (src/adapters)
   * @param {object|null} o.extLink  the link to the browser extension (src/ext-link.js)
   * @param {import('./audit.js').AuditLog} o.audit
   * @param {object} o.config  from loadConfig()
   */
  constructor({ approver, adapters, extLink = null, audit, config, now = () => Date.now() }) {
    if (!approver || typeof approver.ask !== "function") throw new Error("broker: an approver is required");
    if (!audit) throw new Error("broker: an audit log is required");
    this.approver = approver;
    this.adapters = new Map((adapters || []).map((a) => [a.name, a]));
    this.extLink = extLink;
    this.audit = audit;
    this.config = config;
    this.now = now;
    this.sessions = new Map();
    this.grants = new Map();
    this.approvalChain = Promise.resolve();
    this.waiting = 0;
    this.sweeper = setInterval(() => this.sweep(), 15_000);
    this.sweeper.unref?.();
  }

  close() {
    clearInterval(this.sweeper);
    for (const s of [...this.sessions.values()]) this.#end(s, "broker stopped");
  }

  // ------------------------------------------------------------------ sessions

  openSession({ agent, minutes, boundTo = null } = {}) {
    const id = newId("ses");
    const token = randomBytes(24).toString("base64url");
    const max = this.config.grantMinutes * 4; // a session may hold several grants in a row
    const m = Math.min(Math.max(Number(minutes) || max, 1), max);
    const s = {
      id, tokenHash: sha(token), agent: agentLabel(agent), createdAt: this.now(),
      expiresAt: this.now() + m * 60_000, boundTo, grants: new Set(), pending: false,
    };
    this.sessions.set(id, s);
    this.audit.append({ event: "session.open", session: id, agent: s.agent, minutes: m });
    return { session: `${id}.${token}`, expiresAt: new Date(s.expiresAt).toISOString(), agent: s.agent };
  }

  auth(sessionText) {
    if (typeof sessionText !== "string" || sessionText.length > 200) throw new BrokerError("no_session", "no session: open one first");
    const dot = sessionText.indexOf(".");
    const id = sessionText.slice(0, dot);
    const token = sessionText.slice(dot + 1);
    const s = this.sessions.get(id);
    if (!s || dot < 1) throw new BrokerError("no_session", "unknown or ended session");
    const got = sha(token);
    if (got.length !== s.tokenHash.length || !timingSafeEqual(got, s.tokenHash)) throw new BrokerError("no_session", "unknown or ended session");
    if (this.now() >= s.expiresAt) {
      this.#end(s, "expired");
      throw new BrokerError("expired", "session expired");
    }
    return s;
  }

  endSession(sessionText, why = "agent ended the task") {
    const s = this.auth(sessionText);
    this.#end(s, why);
    return { ended: true };
  }

  endBound(boundTo, why) {
    for (const s of [...this.sessions.values()]) if (s.boundTo === boundTo) this.#end(s, why);
  }

  #end(s, why) {
    for (const g of s.grants) this.grants.delete(g);
    this.sessions.delete(s.id);
    this.extLink?.agenticOff?.(s.id);
    this.audit.append({ event: "session.end", session: s.id, why: plainText(why, 80) });
  }

  sweep() {
    const t = this.now();
    for (const g of [...this.grants.values()]) {
      if (t >= g.expiresAt) {
        this.grants.delete(g.id);
        this.sessions.get(g.sessionId)?.grants.delete(g.id);
        this.audit.append({ event: "grant.expire", grant: g.id, session: g.sessionId });
      }
    }
    for (const s of [...this.sessions.values()]) if (t >= s.expiresAt) this.#end(s, "expired");
  }

  // ------------------------------------------------------------------ requests

  async #search(host, siteUrl) {
    const found = [];
    const problems = [];
    await Promise.all([...this.adapters.values()].map(async (a) => {
      try {
        const items = await withTimeout(a.search(host), 60_000, `${a.name} search timed out`);
        for (const it of items || []) {
          if (!it || typeof it.id !== "string") continue;
          if (!siteMatches(siteUrl, it.urls)) continue; // the adapter may be loose; the broker is not
          found.push({
            id: `${a.name}:${it.id}`, adapter: a.name, rawId: it.id,
            title: plainText(it.title, 80), username: safeUsername(it.username),
            urls: (it.urls || []).filter((u) => parseSite(u)).slice(0, 20),
            hasTotp: !!it.hasTotp, exact: hostOf(siteUrl) === hostOf((it.urls || [])[0] || ""),
          });
        }
      } catch (e) {
        problems.push(`${a.name}: ${plainText(e.message, 160)}`);
      }
    }));
    found.sort((x, y) => Number(y.exact) - Number(x.exact) || x.title.localeCompare(y.title));
    return { found: found.slice(0, 8), problems };
  }

  async requestLogin(sessionText, { site, reason, tabUrl } = {}) {
    const s = this.auth(sessionText);
    const siteUrl = parseSite(tabUrl || site);
    if (!siteUrl) throw new BrokerError("bad_request", "site must be a domain or an https URL");
    if (tabUrl && site && hostOf(site) && hostOf(site) !== hostOf(tabUrl) && !hostOf(tabUrl).endsWith("." + hostOf(site))) {
      throw new BrokerError("bad_request", "site and tab_url name different sites");
    }
    if (!pageAllowed(siteUrl.href)) throw new BrokerError("not_https", "touchfill only fills https pages (plain http only on localhost)");
    if (s.pending) throw new BrokerError("busy", "this session already has a request waiting for approval");
    if (this.waiting >= 3) throw new BrokerError("busy", "too many requests are waiting for approval; try again shortly");

    const host = siteUrl.hostname.toLowerCase();
    const why = plainText(reason, 160);
    const { found, problems } = await this.#search(host, siteUrl.href);
    this.audit.append({ event: "request", session: s.id, agent: s.agent, site: host, reason: why, candidates: found.length, problems });
    if (!found.length) {
      return { status: "no_match", site: host, detail: problems.length ? problems.join("; ") : `no saved login fits ${host}` };
    }

    s.pending = true;
    this.waiting++;
    let answer;
    try {
      answer = await (this.approvalChain = this.approvalChain.catch(() => {}).then(() => this.#ask({
        kind: "login", agent: s.agent, site: host, reason: why,
        candidates: found.map(({ id, title, username, urls, hasTotp }) => ({ id, title, username, hosts: matchingHosts(urls), hasTotp })),
        timeoutMs: this.config.approvalTimeoutSeconds * 1000,
      })));
    } finally {
      s.pending = false;
      this.waiting--;
    }

    if (!this.sessions.has(s.id)) throw new BrokerError("no_session", "the session ended while waiting");
    const picked = answer.decision === "approve" ? (answer.itemIds || []).filter((id) => found.some((f) => f.id === id)) : [];
    if (!picked.length) {
      const decision = answer.decision === "approve" ? "deny" : answer.decision;
      this.audit.append({ event: "decision", session: s.id, site: host, decision, approver: this.approver.name, detail: plainText(answer.detail, 120) });
      return { status: decision === "timeout" ? "timeout" : decision === "unavailable" ? "unavailable" : "denied", site: host, detail: plainText(answer.detail, 160) || undefined };
    }

    const minutes = this.config.grantMinutes;
    const g = {
      id: newId("grant"), sessionId: s.id, site: host,
      items: new Map(found.filter((f) => picked.includes(f.id)).map((f) => [f.id, f])),
      createdAt: this.now(), expiresAt: Math.min(this.now() + minutes * 60_000, s.expiresAt),
    };
    this.grants.set(g.id, g);
    s.grants.add(g.id);
    this.audit.append({ event: "decision", session: s.id, site: host, decision: "approve", approver: this.approver.name, grant: g.id, items: [...g.items.keys()], expires: new Date(g.expiresAt).toISOString() });
    if (tabUrl && this.extLink?.connected?.()) Promise.resolve(this.extLink.agenticOn(s.id, tabUrl)).catch(() => {});
    return { status: "approved", grant: g.id, site: host, expiresAt: new Date(g.expiresAt).toISOString(), items: [...g.items.values()].map(publicItem) };
  }

  async #ask(req) {
    try {
      const a = await withTimeout(Promise.resolve(this.approver.ask(req)), req.timeoutMs + 5_000, "approval timed out");
      if (!a || typeof a.decision !== "string") return { decision: "deny", detail: "approver gave no answer" };
      return a;
    } catch (e) {
      return { decision: /timed out/.test(e.message) ? "timeout" : "error", detail: e.message };
    }
  }

  listGrants(sessionText) {
    const s = this.auth(sessionText);
    this.sweep();
    return {
      session: s.id, agent: s.agent, expiresAt: new Date(s.expiresAt).toISOString(),
      grants: [...s.grants].map((id) => this.grants.get(id)).filter(Boolean).map((g) => ({
        grant: g.id, site: g.site, expiresAt: new Date(g.expiresAt).toISOString(), items: [...g.items.values()].map(publicItem),
      })),
    };
  }

  // ------------------------------------------------------------------ fills

  async fillLogin(sessionText, { grant, item, tabUrl } = {}) {
    const s = this.auth(sessionText);
    const gid = plainId(grant);
    const g = gid && this.grants.get(gid);
    if (!g || g.sessionId !== s.id) throw new BrokerError("no_grant", "no such grant in this session");
    if (this.now() >= g.expiresAt) {
      this.sweep();
      throw new BrokerError("expired", "the grant expired; request the login again");
    }
    const iid = typeof item === "string" && item && item.length < 500 ? item : g.items.size === 1 ? [...g.items.keys()][0] : null;
    const it = iid && g.items.get(iid);
    if (!it) throw new BrokerError("no_item", "that item is not part of the grant");
    if (!tabUrl || !pageAllowed(tabUrl)) throw new BrokerError("not_https", "tab_url must be the https page to sign in on");
    if (!siteMatches(tabUrl, it.urls)) throw new BrokerError("site_mismatch", `the login is saved for ${matchingHosts(it.urls).join(", ")}, not ${hostOf(tabUrl)}`);
    if (!this.extLink || !this.extLink.connected()) throw new BrokerError("no_extension", "the touchfill browser extension is not connected");

    const tab = await this.extLink.resolveTab(s.id, tabUrl);
    if (!siteMatches(tab.url, it.urls)) throw new BrokerError("site_mismatch", "the tab is no longer on the login's site");
    const adapter = this.adapters.get(it.adapter);
    if (!adapter) throw new BrokerError("no_adapter", `adapter ${it.adapter} is not loaded`);

    const host = hostOf(tab.url);
    let secret = null;
    let result;
    try {
      try {
        secret = await withTimeout(adapter.getSecret(it.rawId, { reason: `touchfill: ${s.agent} signing in to ${host} (${g.id})` }), 60_000, "timed out");
      } catch (e) {
        // A vault tool's own error text could, in theory, echo a value it was handling. It never
        // goes to the agent or the audit log; only the fact that the read failed does.
        throw new BrokerError("vault_error", `could not read the login from ${adapter.name}${e.message === "timed out" ? " (timed out)" : ""}`);
      }
      if (!secret || (!secret.password && !secret.username)) throw new BrokerError("empty_item", "the login has no username or password");
      result = await this.extLink.fill(tab, {
        sessionId: s.id, hosts: it.urls, username: secret.username || it.username || "",
        password: secret.password || "", totp: secret.totp || "",
      });
    } catch (e) {
      const msg = redact(e.message, secret ? [secret.password, secret.totp] : []);
      this.audit.append({ event: "fill", session: s.id, grant: g.id, item: it.id, site: host, outcome: "error", detail: plainText(msg, 160) });
      if (e instanceof BrokerError) throw new BrokerError(e.code, msg);
      throw new BrokerError("fill_failed", msg);
    } finally {
      if (secret) { secret.password = null; secret.totp = null; secret.username = null; }
      secret = null;
    }
    const outcome = result.ok ? "signed_in" : plainText(result.outcome || "failed", 40);
    this.audit.append({ event: "fill", session: s.id, grant: g.id, item: it.id, site: host, outcome, steps: Number(result.steps) || 0, detail: plainText(result.detail, 160) });
    return { ok: !!result.ok, outcome, detail: plainText(result.detail, 200), item: publicItem(it), url: plainText(result.url, 300) || undefined };
  }

  // ------------------------------------------------------------------ status

  async status({ deep = false } = {}) {
    const adapters = [];
    for (const a of this.adapters.values()) {
      if (!deep) { adapters.push({ name: a.name }); continue; }
      try {
        const st = await withTimeout(a.status(), 30_000, "status timed out");
        adapters.push({ name: a.name, ok: !!st.ok, detail: plainText(st.detail, 160) });
      } catch (e) {
        adapters.push({ name: a.name, ok: false, detail: plainText(e.message, 160) });
      }
    }
    return {
      version: VERSION, approver: this.approver.name, adapters,
      extension: this.extLink ? this.extLink.describe() : { connected: 0 },
      sessions: this.sessions.size, grants: this.grants.size,
    };
  }
}

function publicItem(f) {
  return { id: f.id, title: f.title, username: f.username, sites: matchingHosts(f.urls), hasTotp: f.hasTotp };
}

export function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); t.unref?.(); }),
  ]).finally(() => clearTimeout(t));
}
