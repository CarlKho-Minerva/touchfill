// Proton Pass, through its official command-line tool, pass-cli.
//
// Setup (once): make a Proton Pass agent for blindfill with read access to one vault, and log it in
// with its own session folder, so blindfill never touches your own CLI session:
//   pass-cli agent create blindfill --vault Personal --expiration 1m
//   PROTON_PASS_SESSION_DIR=~/.blindfill/proton pass-cli login --pat <the token it printed>
// Every read blindfill makes carries a reason (PROTON_PASS_AGENT_REASON), which Proton records in
// the agent's own audit log: `pass-cli agent monitor blindfill`.
//
// What pass-cli gives: `item list` returns titles and ids only, so finding logins for a site means
// viewing the items whose title names the site. `item view` returns the whole item, password
// included; this adapter keeps only the title, username and websites from it for search, and drops
// the rest at once. The password is read again only for an approved fill.

import { join } from "node:path";
import { run, errLine } from "./exec.js";
import { readJson, writeJsonPrivate } from "../config.js";

const CONCURRENCY = 4;

function mainLabel(host) {
  const parts = host.replace(/^www\./, "").split(".");
  if (parts.length <= 2) return parts[0];
  // keep the label before the public suffix, roughly: accounts.google.com -> google, foo.co.uk -> foo
  const sld = parts[parts.length - 2];
  return ["co", "com", "org", "net", "gov", "ac", "edu"].includes(sld) && parts.length >= 3 ? parts[parts.length - 3] : sld;
}

export class ProtonPassAdapter {
  constructor({ name = "proton", bin = "pass-cli", command = null, vault = "Personal", sessionDir = null, keyProvider = null, home = null, maxViews = 12 } = {}) {
    this.name = name;
    this.cmd = Array.isArray(command) && command.length ? command.map(String) : [bin];
    this.vault = vault;
    this.maxViews = maxViews;
    this.env = { PROTON_PASS_NO_UPDATE_CHECK: "1" };
    if (sessionDir) this.env.PROTON_PASS_SESSION_DIR = sessionDir;
    if (keyProvider) this.env.PROTON_PASS_KEY_PROVIDER = keyProvider;
    this.indexPath = home ? join(home, `${name}-index.json`) : null;
    this.index = this.indexPath ? readJson(this.indexPath, {}) : {};
    this.listCache = null;
  }

  async #pass(args, reason, timeoutMs = 45_000) {
    return run(this.cmd[0], [...this.cmd.slice(1), ...args], { env: { ...this.env, ...(reason ? { PROTON_PASS_AGENT_REASON: reason } : {}) }, timeoutMs });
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
    const todo = wanted.slice(0, this.maxViews);
    const work = async () => {
      while (todo.length) {
        const i = todo.shift();
        const cached = this.index[i.id];
        if (cached && cached.modified === i.modified) { out.push({ id: i.id, ...cached }); continue; }
        let item;
        try { item = await this.#view(i.id, `blindfill: find logins for ${host}`); } catch { continue; }
        const m = ProtonPassAdapter.meta(item);
        item = null; // the full item, password included, goes no further
        this.index[i.id] = { ...m, modified: i.modified };
        out.push({ id: i.id, ...m });
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));
    if (this.indexPath) writeJsonPrivate(this.indexPath, this.index);
    return out.map(({ modified, ...rest }) => rest);
  }

  async getSecret(id, { reason } = {}) {
    if (!/^[A-Za-z0-9_=+/-]{4,200}$/.test(id)) throw new Error("bad Proton Pass item id");
    const item = await this.#view(id, reason || "blindfill: approved fill");
    const login = item?.content?.content?.Login || {};
    const secret = { username: String(login.username || login.email || ""), password: String(login.password || ""), totp: "" };
    if (login.totp_uri) {
      const r = await this.#pass(["item", "totp", "--vault-name", this.vault, `--item-id=${id}`, "--output", "json"], reason || "blindfill: approved fill");
      const m = r.code === 0 ? /\b(\d{6,8})\b/.exec(r.stdout) : null;
      if (m) secret.totp = m[1];
    }
    return secret;
  }
}
