// Proton Pass, through its official command-line tool, pass-cli.
//
// Setup (once): `touchfill setup proton` makes a Proton Pass agent for touchfill from your own
// pass-cli session, saves its token (in the Mac's login keychain, read back through "tokenCommand",
// or in a file only you can read, "tokenFile") and logs the agent in with its own session folder, so
// touchfill never touches your own CLI session. Proton ends an agent's session after 2 hours; with
// either setting, touchfill logs back in by itself, with the token in pass-cli's environment, never
// on a command line.
// Every read touchfill makes carries a reason (PROTON_PASS_AGENT_REASON), which Proton records in
// the agent's own audit log: `pass-cli agent monitor touchfill`.
//
// What pass-cli gives: `item list` returns titles and ids only, so finding logins for a site means
// viewing the items whose title names the site. `item view` returns the whole item, password
// included; this adapter keeps only the title, username and websites from it for search, and drops
// the rest at once. The password is read again only for an approved fill.

import { join } from "node:path";
import { readFileSync, statSync } from "node:fs";
import { run, errLine } from "./exec.js";
import { readJson, writeJsonPrivate } from "../config.js";

const CONCURRENCY = 4;
// What pass-cli prints when the session it was given is gone (none, or ended after Proton's 2 hours).
const SESSION_GONE = /authenticated client|there is no session|not logged in|session (has )?expired|invalid (access )?token|unauthori[sz]ed|\b401\b|run `?pass-cli login/i;
const TOKEN_VAR = "PROTON_PASS_PERSONAL_ACCESS_TOKEN";

/** A Proton Pass agent token, from what `agent create` printed or a file holding it: "pst_...::...". */
export function parseProtonToken(text) {
  let t = String(text || "").trim();
  if (t.startsWith("{")) { try { t = String(JSON.parse(t).token || ""); } catch { t = ""; } }
  if (t.startsWith(`${TOKEN_VAR}=`)) t = t.slice(TOKEN_VAR.length + 1);
  t = t.trim();
  return /^pst_[A-Za-z0-9_-]+::[A-Za-z0-9_+/=-]+$/.test(t) ? t : null;
}

// The word a login's title has to contain for touchfill to open it. An address (127.0.0.1, ::1), a
// one-word host (localhost) or a label under three letters (x.com) is used whole: on 2026-12-09
// 127.0.0.1 became "0", and touchfill opened every login with a 0 in its title.
// (test/unit/adapters.test.js)
export function mainLabel(host) {
  const h = String(host).toLowerCase().replace(/^www\./, "");
  if (/^[\d.]+$/.test(h) || h.includes(":") || !h.includes(".")) return h;
  const parts = h.split(".");
  // keep the label before the public suffix, roughly: accounts.google.com -> google, foo.co.uk -> foo
  const sld = parts[parts.length - 2];
  const label = parts.length <= 2 ? parts[0]
    : ["co", "com", "org", "net", "gov", "ac", "edu"].includes(sld) && parts.length >= 3 ? parts[parts.length - 3] : sld;
  return label.length >= 3 ? label : h;
}

export class ProtonPassAdapter {
  constructor({ name = "proton", bin = "pass-cli", command = null, vault = "Personal", sessionDir = null, keyProvider = null, tokenFile = null, tokenCommand = null, home = null, maxViews = 12 } = {}) {
    this.name = name;
    this.cmd = Array.isArray(command) && command.length ? command.map(String) : [bin];
    this.vault = vault;
    this.maxViews = maxViews;
    this.env = { PROTON_PASS_NO_UPDATE_CHECK: "1" };
    if (sessionDir) this.env.PROTON_PASS_SESSION_DIR = sessionDir;
    if (keyProvider) this.env.PROTON_PASS_KEY_PROVIDER = keyProvider;
    this.tokenFile = tokenFile ? String(tokenFile) : null;
    this.tokenCommand = Array.isArray(tokenCommand) && tokenCommand.length ? tokenCommand.map(String) : null;
    // Logging back in means logging the old session out first. Without its own session folder that
    // would be your own pass-cli session, the one that can make and renew agents, so it is refused.
    if ((this.tokenFile || this.tokenCommand) && !sessionDir) {
      throw new Error('config.json: a Proton Pass "tokenFile" or "tokenCommand" needs "sessionDir", so touchfill logs in and out of its own session, never yours');
    }
    this.indexPath = home ? join(home, `${name}-index.json`) : null;
    this.index = this.indexPath ? readJson(this.indexPath, {}) : {};
    this.listCache = null;
    this.loggingIn = null;
    this.sessionGen = 0; // goes up each time touchfill logs the agent back in
  }

  #raw(args, reason, timeoutMs) {
    return run(this.cmd[0], [...this.cmd.slice(1), ...args], { env: { ...this.env, ...(reason ? { PROTON_PASS_AGENT_REASON: reason } : {}) }, timeoutMs });
  }

  async #pass(args, reason, timeoutMs = 45_000) {
    const gen = this.sessionGen;
    const r = await this.#raw(args, reason, timeoutMs);
    if (r.code === 0 || !SESSION_GONE.test(r.stderr || "")) return r;
    if (!this.tokenFile && !this.tokenCommand) {
      throw new Error('the Proton Pass agent is not logged in (Proton ends agent sessions after 2 hours). Run `touchfill setup proton`, or add "tokenFile" to this adapter so touchfill can log back in by itself');
    }
    // If another read already logged back in after this one started, use that session: logging in
    // again would log out the fresh session the other reads are using.
    if (this.sessionGen === gen) await this.#relogin();
    return this.#raw(args, reason, timeoutMs);
  }

  async #token() {
    let text;
    if (this.tokenFile) {
      let st;
      try { st = statSync(this.tokenFile); } catch { throw new Error(`the Proton Pass token file ${this.tokenFile} is missing; run \`touchfill setup proton\``); }
      if (process.platform !== "win32" && (st.mode & 0o077)) throw new Error(`the Proton Pass token file ${this.tokenFile} can be read by other users; run: chmod 600 ${this.tokenFile}`);
      text = readFileSync(this.tokenFile, "utf8");
    } else {
      const [cmd, ...args] = this.tokenCommand;
      const r = await run(cmd, args, { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(`tokenCommand failed: ${errLine(r)}`);
      text = r.stdout;
    }
    const token = parseProtonToken(text);
    if (!token) throw new Error("the Proton Pass token touchfill was given is not one (it should look like pst_...::...)");
    return token;
  }

  /** Log the agent back in, once, however many reads noticed the session had gone. */
  #relogin() {
    if (!this.loggingIn) {
      this.loggingIn = (async () => {
        const token = await this.#token();
        await this.#raw(["logout", "--force"], null, 30_000); // touchfill's own session folder only (see the constructor)
        const r = await run(this.cmd[0], [...this.cmd.slice(1), "login"], { env: { ...this.env, [TOKEN_VAR]: token }, timeoutMs: 60_000 });
        if (r.code !== 0) {
          throw new Error(`the Proton Pass agent could not log back in: ${errLine(r, [token])}. If its token expired or was revoked, run \`touchfill setup proton --renew\``);
        }
        this.sessionGen += 1;
      })().finally(() => { this.loggingIn = null; });
    }
    return this.loggingIn;
  }

  async #list() {
    if (this.listCache && Date.now() - this.listCache.at < 60_000) return this.listCache.items;
    const r = await this.#pass(["item", "list", this.vault, "--filter-type", "login", "--output", "json"], null, 90_000);
    if (r.code !== 0) throw new Error(`pass-cli item list failed: ${errLine(r)}`);
    let j;
    try { j = JSON.parse(r.stdout); } catch { throw new Error("pass-cli item list printed something that is not JSON"); }
    const items = (j.items || []).filter((i) => (i.item_type || "login") === "login" && (i.state || "Active") === "Active")
      .map((i) => ({ id: String(i.id), title: String(i.title || ""), modified: String(i.modify_time || "") }));
    this.listCache = { at: Date.now(), items };
    return items;
  }

  async #view(id, reason) {
    const r = await this.#pass(["item", "view", "--vault-name", this.vault, `--item-id=${id}`, "--output", "json"], reason);
    if (r.code !== 0) throw new Error(`pass-cli item view failed: ${errLine(r)}`);
    try { return JSON.parse(r.stdout).item; } catch { throw new Error("pass-cli item view printed something that is not JSON"); }
  }

  static meta(item) {
    const login = item?.content?.content?.Login || {};
    return {
      title: String(item?.content?.title || ""),
      username: String(login.username || login.email || ""),
      urls: [...(login.urls || [])].map(String),
      hasTotp: !!login.totp_uri,
    };
  }

  async status() {
    const items = await this.#list();
    return { ok: true, detail: `${items.length} logins in ${this.vault}` };
  }

  async search(host) {
    const items = await this.#list();
    const label = mainLabel(host);
    const wanted = items.filter((i) => {
      const t = i.title.toLowerCase();
      const cached = this.index[i.id];
      const cachedHit = cached && cached.modified === i.modified && cached.urls.some((u) => u.toLowerCase().includes(label));
      return t.includes(label) || t.includes(host) || cachedHit;
    });
    const out = [];
    const failed = [];
    const todo = wanted.slice(0, this.maxViews);
    const work = async () => {
      while (todo.length) {
        const i = todo.shift();
        const cached = this.index[i.id];
        if (cached && cached.modified === i.modified) { out.push({ id: i.id, ...cached }); continue; }
        let item;
        try { item = await this.#view(i.id, `touchfill: find logins for ${host}`); } catch (e) { failed.push(e); continue; }
        const m = ProtonPassAdapter.meta(item);
        item = null; // the full item, password included, goes no further
        this.index[i.id] = { ...m, modified: i.modified };
        out.push({ id: i.id, ...m });
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));
    if (this.indexPath) writeJsonPrivate(this.indexPath, this.index);
    // A login pass-cli could not open might be the one the site needs, so say so instead of leaving it
    // out: the agent would otherwise hear "no saved login fits" with no reason (2026-12-09).
    if (failed.length) {
      throw new Error(`pass-cli could not open ${failed.length} of the ${out.length + failed.length} logins whose title names ${label}: ${failed[0].message}`);
    }
    return out.map(({ modified, ...rest }) => rest);
  }

  async getSecret(id, { reason } = {}) {
    if (!/^[A-Za-z0-9_=+/-]{4,200}$/.test(id)) throw new Error("bad Proton Pass item id");
    const item = await this.#view(id, reason || "touchfill: approved fill");
    const login = item?.content?.content?.Login || {};
    const secret = { username: String(login.username || login.email || ""), password: String(login.password || ""), totp: "" };
    if (login.totp_uri) {
      const r = await this.#pass(["item", "totp", "--vault-name", this.vault, `--item-id=${id}`, "--output", "json"], reason || "touchfill: approved fill");
      const m = r.code === 0 ? /\b(\d{6,8})\b/.exec(r.stdout) : null;
      if (m) secret.totp = m[1];
    }
    return secret;
  }
}
