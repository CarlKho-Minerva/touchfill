// KeePassXC, through keepassxc-cli, against a local .kdbx database.
//
// Config:
//   { "type": "keepassxc", "database": "/path/vault.kdbx", "keyFile": "/path/vault.keyx",
//     "passwordCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-kdbx"] }
// keyFile and passwordCommand are both optional; use whichever your database needs. The database
// password, when there is one, is fetched by passwordCommand for each read and handed to
// keepassxc-cli on stdin. It is never a command-line argument and never stored by touchfill.

import { run, errLine } from "./exec.js";

export class KeePassXCAdapter {
  constructor({ name = "keepassxc", bin = "keepassxc-cli", command = null, database, keyFile = null, passwordCommand = null, maxShows = 12 } = {}) {
    if (!database) throw new Error("keepassxc adapter: database is required");
    this.name = name;
    this.cmd = Array.isArray(command) && command.length ? command.map(String) : [bin];
    this.database = database;
    this.keyFile = keyFile;
    this.passwordCommand = Array.isArray(passwordCommand) && passwordCommand.length ? passwordCommand : null;
    this.maxShows = maxShows;
  }

  #unlockArgs() {
    const a = ["-q"];
    if (this.keyFile) a.push("-k", this.keyFile);
    if (!this.passwordCommand) a.push("--no-password");
    return a;
  }

  async #dbPassword() {
    if (!this.passwordCommand) return null;
    const [cmd, ...args] = this.passwordCommand;
    const r = await run(cmd, args, { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`passwordCommand failed: ${errLine(r)}`);
    return r.stdout.replace(/\r?\n$/, "");
  }

  async #cli(sub, args) {
    const pw = await this.#dbPassword();
    const r = await run(this.cmd[0], [...this.cmd.slice(1), sub, ...this.#unlockArgs(), ...args], { input: pw === null ? "" : pw + "\n", timeoutMs: 30_000 });
    return { r, pw };
  }

  async status() {
    const { r, pw } = await this.#cli("ls", [this.database]);
    if (r.code !== 0) throw new Error(`keepassxc-cli ls failed: ${errLine(r, [pw])}`);
    return { ok: true, detail: "database opens" };
  }

  async #show(path, attrs, { secret = false } = {}) {
    const args = [];
    if (secret) args.push("-s");
    for (const a of attrs) args.push("-a", a);
    const { r, pw } = await this.#cli("show", [...args, this.database, path]);
    if (r.code !== 0) throw new Error(`keepassxc-cli show failed: ${errLine(r, [pw])}`);
    return r.stdout.split(/\r?\n/);
  }

  async search(host) {
    const { r, pw } = await this.#cli("search", [this.database, `url:${host.replace(/^www\./, "")}`]);
    if (r.code !== 0) {
      if (/no results/i.test(r.stdout + r.stderr)) return [];
      throw new Error(`keepassxc-cli search failed: ${errLine(r, [pw])}`);
    }
    const paths = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/no results/i.test(l)).slice(0, this.maxShows);
    const out = [];
    for (const path of paths) {
      try {
        const [title = "", username = "", url = ""] = await this.#show(path, ["Title", "UserName", "URL"]);
        out.push({ id: path, title, username, urls: url ? [url] : [], hasTotp: false });
      } catch { /* skip an entry that will not open */ }
    }
    return out;
  }

  async getSecret(id) {
    if (typeof id !== "string" || !id || id.length > 400) throw new Error("bad KeePassXC entry path");
    const [username = "", password = ""] = await this.#show(id, ["UserName", "Password"], { secret: true });
    let totp = "";
    try {
      const { r } = await this.#cli("show", ["-t", this.database, id]);
      const m = r.code === 0 ? /^\s*(\d{6,8})\s*$/m.exec(r.stdout) : null;
      if (m) totp = m[1];
    } catch { /* no TOTP on this entry */ }
    return { username, password, totp };
  }
}
