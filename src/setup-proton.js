// `touchfill setup proton`: give touchfill its own Proton Pass agent in one step.
//
// It runs in your own pass-cli session (you must be logged in to it: `pass-cli login`), because only
// that session can make or renew an agent. It saves the agent's token in your login keychain on a
// Mac (through `security -i` on stdin, so the token is never a command-line argument), or in a file
// only you can read elsewhere or with --token-file, logs the agent in with touchfill's own session
// folder, and points config.json at both. The token is never printed and never written anywhere else.

import { join } from "node:path";
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { run, errLine } from "./adapters/exec.js";
import { parseProtonToken } from "./adapters/proton.js";
import { ensureHome, writeJsonPrivate } from "./config.js";

const EXPIRATIONS = ["1h", "1d", "1w", "1m", "3m", "6m", "1y"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export const KEYCHAIN_SERVICE = "touchfill-proton";

export async function setupProton({ home = ensureHome(), name = "touchfill", vault = "Personal", expiration = "1m", renew = false, command = null, store = process.platform === "darwin" ? "keychain" : "file", security = ["security"] } = {}) {
  if (!["keychain", "file"].includes(store)) throw new Error('store must be "keychain" or "file"');
  if (!NAME.test(name)) throw new Error("the agent name may use letters, digits, dot, dash and underscore");
  if (!EXPIRATIONS.includes(expiration)) throw new Error(`--expiration must be one of ${EXPIRATIONS.join(", ")}`);
  if (!vault || /[\r\n]/.test(vault)) throw new Error("--vault needs a vault name");
  const configPath = join(home, "config.json");
  // Read before anything is made: a config.json that can't be read stops setup with no agent created,
  // rather than being replaced by a new one that loses what was in it.
  let cfg = {};
  if (existsSync(configPath)) {
    try { cfg = JSON.parse(readFileSync(configPath, "utf8")); } catch (e) { throw new Error(`cannot read ${configPath}: ${e.message}. Fix it or move it aside, then run setup again; nothing was changed`); }
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg) || (cfg.adapters !== undefined && !Array.isArray(cfg.adapters))) {
      throw new Error(`${configPath} is not a touchfill config (it should be an object, with "adapters" a list). Nothing was changed`);
    }
  }
  const adapters = Array.isArray(cfg.adapters) ? cfg.adapters : [];
  const at = adapters.findIndex((a) => a && a.type === "proton" && (a.name || "proton") === "proton");
  // Use the pass-cli the existing Proton adapter names, if it names one.
  const known = at >= 0 ? adapters[at] : {};
  const cmd = command || (Array.isArray(known.command) && known.command.length ? known.command.map(String) : [known.bin || "pass-cli"]);
  const [bin, ...pre] = cmd;
  const sessionDir = join(home, "proton");
  const tokenFile = join(home, "proton-token");
  const quiet = { PROTON_PASS_NO_UPDATE_CHECK: "1" };

  // 1. Make (or renew) the agent in your own session. PROTON_PASS_SESSION_DIR is cleared so this
  //    cannot run in an agent's session by accident.
  //    `agent create` always prints JSON and has no --output option (pass-cli 2.7.1 help and docs);
  //    `agent renew` takes --output json.
  const args = renew
    ? ["agent", "renew", name, "--expiration", expiration, "--output", "json"]
    : ["agent", "create", name, "--expiration", expiration, "--vault", vault];
  const made = await run(bin, [...pre, ...args], { env: quiet, unset: ["PROTON_PASS_SESSION_DIR", "PROTON_PASS_PERSONAL_ACCESS_TOKEN"], timeoutMs: 180_000 });
  if (made.code !== 0) {
    const why = errLine(made);
    if (/authenticated client|no session|not logged in/i.test(why)) throw new Error("log in to your own Proton account in pass-cli first (pass-cli login), then run this again");
    if (!renew && /exist/i.test(why)) throw new Error(`an agent named "${name}" already exists: run \`touchfill setup proton --renew\` to give it a new token, or pick another --name`);
    throw new Error(`pass-cli agent ${renew ? "renew" : "create"} failed: ${why}`);
  }
  const token = parseProtonToken(made.stdout);
  made.stdout = "";
  if (!token) throw new Error(`pass-cli ${renew ? "renewed" : "made"} the agent "${name}" but printed no token touchfill could read; nothing was saved. Run \`touchfill setup proton --renew\` to get a new one`);

  // 2. Save the token where only you can read it.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  let where;
  let tokenSource;
  if (store === "keychain") {
    // add-generic-password goes to security's own prompt on stdin, so the token is never an argument.
    // The token's characters (letters, digits, _ - + / = :) need no escaping inside the quotes.
    const [sec, ...secPre] = security;
    const add = await run(sec, [...secPre, "-i"], { input: `add-generic-password -U -a ${name} -s ${KEYCHAIN_SERVICE} -w "${token}"\n`, timeoutMs: 60_000 });
    const read = ["find-generic-password", "-a", name, "-s", KEYCHAIN_SERVICE, "-w"];
    const back = add.code === 0 && !/returned -\d/.test(add.stdout + add.stderr) ? await run(sec, [...secPre, ...read], { timeoutMs: 30_000 }) : null;
    const ok = back && back.code === 0 && back.stdout.trim() === token;
    if (back) back.stdout = "";
    if (!ok) {
      throw new Error(`the agent "${name}" exists now, but its token could not be saved in your login keychain (${errLine(add, [token])}). Run this from your own Terminal on the Mac, not over ssh: touchfill setup proton --renew`);
    }
    where = `your login keychain (service ${KEYCHAIN_SERVICE}, account ${name})`;
    tokenSource = { tokenCommand: [...security, ...read], tokenFile: undefined };
  } else {
    writeFileSync(tokenFile, token, { mode: 0o600 });
    try { chmodSync(tokenFile, 0o600); } catch { /* Windows: the folder's own permissions apply */ }
    where = tokenFile;
    tokenSource = { tokenFile, tokenCommand: undefined };
  }

  // 3. Log the agent in with touchfill's own session folder, and check what it can see.
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const agentEnv = { ...quiet, PROTON_PASS_SESSION_DIR: sessionDir };
  await run(bin, [...pre, "logout", "--force"], { env: agentEnv, timeoutMs: 30_000 });
  const login = await run(bin, [...pre, "login"], { env: { ...agentEnv, PROTON_PASS_PERSONAL_ACCESS_TOKEN: token }, timeoutMs: 60_000 });
  if (login.code !== 0) throw new Error(`the token was saved in ${where}, but the agent could not log in: ${errLine(login, [token])}`);
  const list = await run(bin, [...pre, "item", "list", vault, "--filter-type", "login", "--output", "json"], { env: agentEnv, timeoutMs: 90_000 });
  let logins = null;
  let listProblem = list.code === 0 ? null : errLine(list, [token]);
  if (list.code === 0) { try { logins = (JSON.parse(list.stdout).items || []).length; } catch { listProblem = "pass-cli item list printed something that is not JSON"; } }
  list.stdout = "";

  // 4. Point config.json at the session and the token file. Other adapters stay as they are.
  const mine = { type: "proton", vault, sessionDir, ...tokenSource };
  if (at >= 0) adapters[at] = JSON.parse(JSON.stringify({ ...adapters[at], ...mine })); // drops the setting it replaced
  else adapters.unshift(mine);
  writeJsonPrivate(configPath, { ...cfg, adapters });

  return { name, vault, expiration, renewed: renew, where, sessionDir, configPath, logins, listProblem };
}
