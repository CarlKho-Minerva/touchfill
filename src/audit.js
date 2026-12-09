// The audit log: one JSON line per event, each line carrying the hash of the line before it, so an
// edit or a deleted line in the middle shows up when the chain is checked (`blindfill audit --verify`).
// It never holds a secret: entries are checked for secret-looking fields before they are written.

import { appendFileSync, existsSync, readFileSync, openSync, closeSync, fstatSync, readSync } from "node:fs";
import { createHash } from "node:crypto";

const GENESIS = "0".repeat(64);
const SECRET_KEYS = /^(password|passwd|pass|secret|totp|otp|code|token|value|values|credential|credentials)$/i;

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function checkNoSecrets(obj, path = "") {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEYS.test(k) && v !== null && typeof v !== "boolean" && typeof v !== "number") {
      throw new Error(`audit: refusing to write a field named ${path}${k}`);
    }
    if (v && typeof v === "object") checkNoSecrets(v, `${path}${k}.`);
  }
}

function lastLine(path) {
  if (!existsSync(path)) return null;
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (!size) return null;
    const chunk = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(chunk);
    readSync(fd, buf, 0, chunk, size - chunk);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    return lines.length ? lines[lines.length - 1] : null;
  } finally {
    closeSync(fd);
  }
}

export class AuditLog {
  constructor(path, { now = () => new Date() } = {}) {
    this.path = path;
    this.now = now;
    const last = lastLine(path);
    try {
      this.prev = last ? JSON.parse(last).hash : GENESIS;
    } catch {
      this.prev = GENESIS; // a torn last line; verify() will report it
    }
  }

  append(event) {
    checkNoSecrets(event);
    const entry = { ts: this.now().toISOString(), ...event, prev: this.prev };
    const hash = sha256(JSON.stringify(entry));
    const line = JSON.stringify({ ...entry, hash });
    appendFileSync(this.path, line + "\n", { mode: 0o600 });
    this.prev = hash;
    return { ...entry, hash };
  }

  tail(n = 20) {
    if (!existsSync(this.path)) return [];
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    return lines.slice(-n).map((l) => {
      try { return JSON.parse(l); } catch { return { unreadable: true }; }
    });
  }

  static verify(path) {
    if (!existsSync(path)) return { ok: true, entries: 0 };
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    let prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let e;
      try { e = JSON.parse(lines[i]); } catch { return { ok: false, entries: lines.length, brokenAt: i + 1, why: "unreadable line" }; }
      const { hash, ...rest } = e;
      if (rest.prev !== prev) return { ok: false, entries: lines.length, brokenAt: i + 1, why: "chain broken (a line was removed or reordered)" };
      if (sha256(JSON.stringify(rest)) !== hash) return { ok: false, entries: lines.length, brokenAt: i + 1, why: "line was edited" };
      prev = hash;
    }
    return { ok: true, entries: lines.length };
  }
}
