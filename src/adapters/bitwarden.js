// Bitwarden (and Vaultwarden), through the official bw command-line tool.
//
// Unlock bw yourself and give blindfill the session key, either in the environment the broker starts
// with (BW_SESSION) or through a command that prints it:
//   { "type": "bitwarden", "sessionCommand": ["security", "find-generic-password", "-w", "-s", "blindfill-bw"] }
// bw returns whole items, passwords included, from `list items`; this adapter keeps only the name,
// username and websites for search and reads the password again only for an approved fill.

import { run, errLine } from "./exec.js";

export class BitwardenAdapter {
  constructor({ name = "bitwarden", bin = "bw", command = null, sessionCommand = null } = {}) {
    this.name = name;
    this.cmd = Array.isArray(command) && command.length ? command.map(String) : [bin];
    this.sessionCommand = Array.isArray(sessionCommand) && sessionCommand.length ? sessionCommand : null;
  }

  async #env() {
    const env = { BW_NOINTERACTION: "true" };
    if (this.sessionCommand) {
      const [cmd, ...args] = this.sessionCommand;
      const r = await run(cmd, args, { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(`sessionCommand failed: ${errLine(r)}`);
      env.BW_SESSION = r.stdout.trim();
    }
    return env;
  }

  async #bw(args) {
    const env = await this.#env();
    const r = await run(this.cmd[0], [...this.cmd.slice(1), ...args], { env, timeoutMs: 45_000 });
    return { r, session: env.BW_SESSION };
  }

  async status() {
    const { r } = await this.#bw(["status"]);
    let s = {};
    try { s = JSON.parse(r.stdout); } catch { /* fall through */ }
    if (s.status !== "unlocked") throw new Error(`bw is ${s.status || "not answering"}; unlock it and pass the session key`);
    return { ok: true, detail: "vault unlocked" };
  }

  static meta(item) {
    const login = item.login || {};
    return {
      id: String(item.id),
      title: String(item.name || ""),
      username: String(login.username || ""),
      urls: (login.uris || []).map((u) => String(u.uri || "")).filter(Boolean),
      hasTotp: !!login.totp,
    };
  }

  async search(host) {
    const { r, session } = await this.#bw(["list", "items", "--url", `https://${host}`]);
    if (r.code !== 0) throw new Error(`bw list items failed: ${errLine(r, [session])}`);
    let items;
    try { items = JSON.parse(r.stdout); } catch { throw new Error("bw list items printed something that is not JSON"); }
    const out = (Array.isArray(items) ? items : []).filter((i) => i && i.type === 1 && i.login).map(BitwardenAdapter.meta);
    items = null;
    return out;
  }

  async getSecret(id) {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new Error("bad Bitwarden item id");
    const { r, session } = await this.#bw(["get", "item", id]);
    if (r.code !== 0) throw new Error(`bw get item failed: ${errLine(r, [session])}`);
    const item = JSON.parse(r.stdout);
    const login = item.login || {};
    const secret = { username: String(login.username || ""), password: String(login.password || ""), totp: "" };
    if (login.totp) {
      const t = await this.#bw(["get", "totp", id]);
      const m = t.r.code === 0 ? /\b(\d{6,8})\b/.exec(t.r.stdout) : null;
      if (m) secret.totp = m[1];
    }
    return secret;
  }
}
