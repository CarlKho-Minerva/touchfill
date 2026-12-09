// Where touchfill keeps its state, and what its config file may say.
//
// The config file chooses password-manager adapters, the extension port and how long grants last.
// It cannot choose how approval happens: the approver is picked from the operating system alone
// (src/approvers/index.js), and nothing here, in an environment variable or on a command line can
// turn approval off.

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const DEFAULT_PORT = 47017;
export const MAX_GRANT_MINUTES = 8 * 60;

export function touchfillHome() {
  // TOUCHFILL_HOME only moves the state folder (tests use a temporary one). It changes no behaviour.
  return process.env.TOUCHFILL_HOME || join(homedir(), ".touchfill");
}

export function ensureHome(home = touchfillHome()) {
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  try { chmodSync(home, 0o700); } catch { /* Windows ignores modes; the folder is under the user's profile */ }
  return home;
}

export function agentSocketPath(home = touchfillHome()) {
  if (process.platform === "win32") {
    const tag = createHash("sha256").update(home.toLowerCase()).digest("hex").slice(0, 12);
    return `\\\\.\\pipe\\touchfill-${userInfo().username}-${tag}`;
  }
  return join(home, "agent.sock");
}

const DEFAULTS = {
  port: DEFAULT_PORT,
  grantMinutes: 30,
  approvalTimeoutSeconds: 120,
  // biometrics: Touch ID only. biometrics-or-watch: Touch ID or an Apple Watch double-press.
  // owner: Touch ID, or the Mac's login password if Touch ID is unavailable.
  approval: { macos: "biometrics" },
  adapters: [],
};

export function loadConfig(home = touchfillHome()) {
  const path = join(home, "config.json");
  let user = {};
  if (existsSync(path)) {
    try {
      user = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Error(`cannot read ${path}: ${e.message}`);
    }
  }
  const cfg = { ...DEFAULTS, ...user, approval: { ...DEFAULTS.approval, ...(user.approval || {}) } };
  cfg.port = Number(cfg.port) || DEFAULT_PORT;
  cfg.grantMinutes = Math.min(Math.max(Number(cfg.grantMinutes) || DEFAULTS.grantMinutes, 1), MAX_GRANT_MINUTES);
  cfg.approvalTimeoutSeconds = Math.min(Math.max(Number(cfg.approvalTimeoutSeconds) || 120, 10), 600);
  if (!["biometrics", "biometrics-or-watch", "owner"].includes(cfg.approval.macos)) cfg.approval.macos = "biometrics";
  if (!Array.isArray(cfg.adapters)) cfg.adapters = [];
  // A leading ~ in a path setting means the home folder, as it would in a shell.
  cfg.adapters = cfg.adapters.map((a) => {
    if (!a || typeof a !== "object") return a;
    const out = { ...a };
    for (const k of ["sessionDir", "database", "keyFile", "tokenFile"]) if (typeof out[k] === "string") out[k] = expandHome(out[k]);
    return out;
  });
  // Keys that look like an attempt to turn approval off are rejected loudly, not ignored quietly.
  for (const k of Object.keys(user)) {
    if (/approve|bypass|skip|unattended|headless|yolo/i.test(k) && k !== "approval" && k !== "approvalTimeoutSeconds") {
      throw new Error(`config.json: "${k}" is not a setting. Approval cannot be switched off.`);
    }
  }
  return { ...cfg, path, home };
}

export function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

export function writeJsonPrivate(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows */ }
}

export function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}
