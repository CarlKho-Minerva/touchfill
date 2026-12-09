// A security tool's source must read the same to a reviewer as to the compiler: no invisible or
// direction-changing characters ("Trojan Source", CVE-2021-42574) anywhere in the repo.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("no invisible or bidirectional control characters in the repo", () => {
  const bad = (cp) => cp === 0 || cp === 0x2028 || cp === 0x2029 || (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x2069) || cp === 0xfeff;
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (["node_modules", ".git"].includes(e.name) ? [] : walk(join(d, e.name))) : [join(d, e.name)]);
  for (const f of walk(root).filter((f) => /\.(js|json|md|swift|ps1|html|yml|cjs|mjs)$/.test(f))) {
    for (const ch of readFileSync(f, "utf8")) assert.ok(!bad(ch.codePointAt(0)), `${f} holds U+${ch.codePointAt(0).toString(16)}`);
  }
});

test("the extension never writes to the console, where a page or another extension could read it", () => {
  const dir = join(root, "extension");
  const files = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".js"));
  assert.ok(files.length >= 4, "found the extension's scripts");
  for (const f of files) {
    const code = readFileSync(join(dir, f), "utf8").replace(/\/\/.*$/gm, "");
    assert.ok(!/\bconsole\s*\.|\bdebugger\b/.test(code), `extension/${f} writes to the console`);
  }
});

test("the broker's only log line is its startup line", () => {
  const src = readdirSync(join(root, "src"), { recursive: true }).filter((f) => f.endsWith(".js"));
  const calls = src.flatMap((f) => [...readFileSync(join(root, "src", f), "utf8").matchAll(/\blog\(`[^`]*`\)/g)].map((m) => `${f}: ${m[0]}`));
  assert.equal(calls.length, 1, calls.join("\n"));
  assert.match(calls[0], /broker ready/);
});
