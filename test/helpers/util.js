// TEST ONLY. Shared helpers: canary secrets, temporary folders, leak checks.

import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";

/** A secret that cannot appear anywhere by accident. */
export function canary(label = "PW") {
  return `CANARY-${label}-${randomBytes(9).toString("base64url")}`;
}

export function tempHome(prefix = "bf-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function rmrf(path) {
  try { rmSync(path, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Assert none of `secrets` occurs in `text` (also checks base64 and URL-encoded forms). */
export function assertNoLeak(text, secrets, where) {
  const s = String(text);
  for (const sec of secrets) {
    if (!sec) continue;
    const forms = [sec, Buffer.from(sec).toString("base64"), encodeURIComponent(sec)];
    for (const f of forms) assert.ok(!s.includes(f), `secret leaked into ${where}`);
  }
}

/**
 * Every regular file under `dir`, read as text (binary files too: a leak is a leak).
 * Sockets and pipes are skipped: they hold no bytes at rest, and opening one fails on macOS.
 */
export function readTree(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && statSync(p).size < 20 << 20) out.push({ path: p, text: readFileSync(p).toString("latin1") });
    }
  };
  walk(dir);
  return out;
}

export function testConfig(home, extra = {}) {
  return { port: 0, grantMinutes: 30, approvalTimeoutSeconds: 30, approval: { macos: "biometrics" }, adapters: [], home, path: join(home, "config.json"), ...extra };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
