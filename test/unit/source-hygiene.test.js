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
