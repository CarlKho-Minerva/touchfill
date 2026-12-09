// 1Password, through its official command-line tool, op (version 2.18 or later).
//
// Two ways to sign op in, both 1Password's own:
//   - The desktop app integration (Settings > Developer > Integrate with 1Password CLI). The first
//     read after the broker starts, and again after 10 idle minutes, 1Password shows its own Touch ID
//     or Windows Hello prompt naming the process that asked. That prompt comes on top of touchfill's.
//       { "type": "1password", "vault": "Agents" }
//   - A service account scoped to one vault, for a machine with no one at it. touchfill reads the
//     token from a command at each call and passes it to op in the environment, never as an argument:
//       { "type": "1password", "vault": "Agents",
//         "tokenCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-op"] }
//
// Search uses `op item list`, which returns titles, usernames and websites but no secrets. The
// password and one-time code are read with `op item get` only for an approved fill. op's list doesn't
// say which logins hold a one-time code, so search reports hasTotp false; an approved fill still
// types the code when the login has one.

import { run, errLine } from "./exec.js";

const ID = /^[A-Za-z0-9]{20,40}$/;

export class OnePasswordAdapter {
  constructor({ name = "1password", bin = "op", command = null, vault = null, account = null, tokenCommand = null } = {}) {
    this.name = name;
    this.cmd = Array.isArray(command) && command.length ? command.map(String) : [bin];
    this.vault = vault ? String(vault) : null;
    this.account = account ? String(account) : null;
    this.tokenCommand = Array.isArray(tokenCommand) && tokenCommand.length ? tokenCommand.map(String) : null;
    if (this.tokenCommand && !this.vault) throw new Error('config.json: a 1Password service account needs a "vault"');
  }

  async #env() {
    if (!this.tokenCommand) return null;
    const [cmd, ...args] = this.tokenCommand;
    const r = await run(cmd, args, { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`tokenCommand failed: ${errLine(r)}`);
    const token = r.stdout.trim();
    if (!token) throw new Error("tokenCommand printed nothing");
    return { OP_SERVICE_ACCOUNT_TOKEN: token };
  }

  #scope() {
    const a = [];
    if (this.vault) a.push("--vault", this.vault);
    if (this.account) a.push("--account", this.account);
    return a;
  }

  async #op(args, timeoutMs = 60_000) {
    const env = await this.#env();
    const r = await run(this.cmd[0], [...this.cmd.slice(1), ...args], { env, timeoutMs });
    return { r, hide: env ? [env.OP_SERVICE_ACCOUNT_TOKEN] : [] };
  }

  async status() {
    if (this.tokenCommand) {
      const { r, hide } = await this.#op(["whoami", "--format", "json"]);
      if (r.code !== 0) throw new Error(`op whoami failed: ${errLine(r, hide)}`);
      return { ok: true, detail: `service account, vault ${this.vault}` };
    }
    const { r } = await this.#op(["account", "list", "--format", "json"]);
    if (r.code !== 0) throw new Error(`op account list failed: ${errLine(r)}`);
    let accounts = [];
    try { accounts = JSON.parse(r.stdout || "[]"); } catch { /* fall through */ }
    if (!Array.isArray(accounts) || accounts.length === 0) {
      throw new Error("op knows no 1Password account; turn on Settings > Developer > Integrate with 1Password CLI in the 1Password app");
    }
    return { ok: true, detail: `desktop app integration${this.vault ? `, vault ${this.vault}` : ""}; 1Password asks for its own approval too` };
  }

  static meta(item) {
    // 1Password often saves a website as a bare host ("github.com"); the broker matches full
    // addresses, so a bare one is read as https.
    const urls = (Array.isArray(item.urls) ? item.urls : [])
      .map((u) => String((u && u.href) || "").trim())
      .filter(Boolean)
      .map((h) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(h) ? h : `https://${h}`));
    return {
      id: String(item.id),
      title: String(item.title || ""),
      username: String(item.additional_information || ""),
      urls,
      hasTotp: false,
    };
  }

  async search(host) {
    const { r, hide } = await this.#op(["item", "list", "--categories", "Login", "--format", "json", ...this.#scope()]);
    if (r.code !== 0) throw new Error(`op item list failed: ${errLine(r, hide)}`);
    let items;
    try { items = JSON.parse(r.stdout || "[]"); } catch { throw new Error("op item list printed something that is not JSON"); }
    const h = String(host).toLowerCase();
    return (Array.isArray(items) ? items : [])
      .filter((i) => i && ID.test(String(i.id)) && String(i.category || "").toUpperCase() === "LOGIN")
      .map(OnePasswordAdapter.meta)
      .filter((m) => m.urls.some((u) => u.toLowerCase().includes(h.replace(/^www\./, ""))));
  }

  async getSecret(id) {
    if (!ID.test(id)) throw new Error("bad 1Password item id");
    const { r, hide } = await this.#op(["item", "get", id, "--format", "json", "--reveal", ...this.#scope()]);
    if (r.code !== 0) throw new Error(`op item get failed: ${errLine(r, hide)}`);
    let item = JSON.parse(r.stdout);
    const fields = Array.isArray(item.fields) ? item.fields : [];
    const by = (purpose) => fields.find((f) => f && f.purpose === purpose);
    const otp = fields.find((f) => f && String(f.type || "").toUpperCase() === "OTP");
    const secret = {
      username: String(by("USERNAME")?.value || ""),
      password: String(by("PASSWORD")?.value || ""),
      totp: otp && /^\d{6,8}$/.test(String(otp.totp || "")) ? String(otp.totp) : "",
    };
    item = null;
    if (otp && !secret.totp) {
      const t = await this.#op(["item", "get", id, "--otp", ...this.#scope()]);
      const m = t.r.code === 0 ? /\b(\d{6,8})\b/.exec(t.r.stdout) : null;
      if (m) secret.totp = m[1];
    }
    return secret;
  }
}
