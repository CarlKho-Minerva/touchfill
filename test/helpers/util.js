// TEST ONLY. Shared helpers: canary secrets, temporary folders, leak checks.

import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync, cpSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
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

/**
 * A copy of the extension whose default broker port is `port`, so a test browser never reaches the
 * real broker on 47017. Before 2026-12-08 the tests loaded the extension as shipped and moved it to the
 * test broker's port only after it had started; on a machine running touchfill, its first connection
 * went to the person's own broker, which would ask them to approve pairing a throwaway test browser.
 * Pass a port nothing listens on (closedPort()) when the test wants to connect the extension itself.
 */
export function extensionFor(port) {
  const dir = mkdtempSync(join(tmpdir(), "tf-ext-"));
  cpSync(fileURLToPath(new URL("../../extension", import.meta.url)), dir, { recursive: true });
  const bg = join(dir, "background.js");
  const src = readFileSync(bg, "utf8");
  const out = src.replace(/const DEFAULT_PORT = \d+;/, `const DEFAULT_PORT = ${Number(port)};`);
  assert.notEqual(out, src, "extensionFor: the DEFAULT_PORT line moved; update this helper");
  writeFileSync(bg, out);
  return dir;
}

/** A local port nothing is listening on (it was free a moment ago). */
export async function closedPort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}
