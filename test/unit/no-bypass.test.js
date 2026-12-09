// There must be no way, short of editing the code, to get a yes without a person. These tests read
// the shipped code itself and run the shipped daemon with every "auto approve" knob we could think of.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { loadConfig } from "../../src/config.js";
import { platformApprover } from "../../src/approvers/index.js";
import { tempHome, rmrf, sleep } from "../helpers/util.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const shipped = () => {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(join(root, d), { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|swift|ps1|json|html)$/.test(e.name)) out.push({ path: p, text: readFileSync(join(root, p), "utf8") });
    }
  };
  for (const d of ["bin", "src", "extension"]) walk(d);
  return out;
};

test("shipped code never imports test code", () => {
  for (const f of shipped()) assert.ok(!/from\s+["'][^"']*test\//.test(f.text) && !/import\(["'][^"']*test\//.test(f.text), `${f.path} imports test code`);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.ok(!pkg.files.some((f) => f.startsWith("test")), "test/ is not published");
});

test("the only environment variables shipped code reads move folders, never behaviour", () => {
  const allowed = new Set(["TOUCHFILL_HOME", "TOUCHFILL_SESSION"]);
  // PATH only where install-launchd copies it into the broker's launchd job, so the broker finds the
  // same password-manager tools the person's shell does.
  const allowedIn = { PATH: ["bin/touchfill.js"] };
  for (const f of shipped().filter((f) => f.path.endsWith(".js"))) {
    const where = f.path.split("\\").join("/");
    for (const m of f.text.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) {
      assert.ok(allowed.has(m[1]) || (allowedIn[m[1]] || []).some((s) => where.endsWith(s)), `${f.path} reads process.env.${m[1]}`);
    }
    assert.ok(!/process\.env\[/.test(f.text), `${f.path} reads process.env by computed name`);
  }
});

test("no approve-without-a-person switch exists anywhere in shipped code", () => {
  const banned = /auto[-_ ]?approv|skip[-_ ]?approv|no[-_ ]?prompt|--yes\b|--force-approve|always[-_ ]?allow|TOUCHFILL_APPROVE/i;
  for (const f of shipped()) assert.ok(!banned.test(f.text), `${f.path} mentions an approval bypass`);
});

test("the daemon program reads no command-line options", () => {
  const d = readFileSync(join(root, "bin", "touchfilld.js"), "utf8") + readFileSync(join(root, "src", "run-daemon.js"), "utf8");
  assert.ok(!/process\.argv/.test(d));
  assert.match(d, /platformApprover\(config\)/);
});

test("config cannot switch approval off", () => {
  const home = tempHome();
  try {
    for (const key of ["autoApprove", "skipApproval", "bypass", "unattended", "headlessApprove"]) {
      writeFileSync(join(home, "config.json"), JSON.stringify({ [key]: true }));
      assert.throws(() => loadConfig(home), /Approval cannot be switched off/);
    }
    writeFileSync(join(home, "config.json"), JSON.stringify({ approval: { macos: "none" } }));
    assert.equal(loadConfig(home).approval.macos, "biometrics", "an unknown approval mode falls back to fingerprint only");
  } finally {
    rmrf(home);
  }
});

test("the macOS helper says yes only from LocalAuthentication; the Windows one only from Windows Hello", () => {
  const swift = readFileSync(join(root, "src/approvers/macos/approve.swift"), "utf8");
  const approves = [...swift.matchAll(/answer\("approve"/g)];
  assert.equal(approves.length, 1);
  const line = swift.split("\n").find((l) => l.includes('answer("approve"'));
  assert.match(line, /if ok \{/, "the one approve sits inside evaluatePolicy's success branch");
  assert.ok(!/ProcessInfo\.processInfo\.environment|CommandLine\.arguments/.test(swift), "reads no environment or arguments");
  const ps1 = readFileSync(join(root, "src/approvers/windows/approve.ps1"), "utf8");
  for (const l of ps1.split("\n").filter((l) => /Send-Answer 'approve'/.test(l))) assert.match(l, /Verified|chosen/);
  assert.match(ps1, /if \("\$result" -eq 'Verified'\)/);
  assert.ok(!/\$env:|\$args/.test(ps1), "reads no environment or arguments");
});

test("on a system with no approval prompt, the shipped daemon denies everything, whatever the environment says",
  { skip: process.platform === "darwin" || process.platform === "win32" ? "would show a real prompt on this OS; runs on Linux CI" : false },
  async () => {
    assert.equal(platformApprover({}).name, "none");
    const home = tempHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 0, adapters: [] }));
    const env = { ...process.env, TOUCHFILL_HOME: home, TOUCHFILL_AUTO_APPROVE: "1", TOUCHFILL_APPROVER: "test", APPROVE: "yes", CI: "true" };
    const d = spawn(process.execPath, [join(root, "bin", "touchfilld.js"), "--auto-approve", "--approver=test"], { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    d.stderr.on("data", (c) => (err += c));
    try {
      for (let i = 0; i < 50 && !/ready/.test(err); i++) await sleep(100);
      assert.match(err, /approval by none/);
      const r = spawnSync(process.execPath, [join(root, "bin", "touchfill.js"), "status", "--json"], { env, encoding: "utf8" });
      assert.equal(JSON.parse(r.stdout).approver, "none");
    } finally {
      d.kill();
      rmrf(home);
    }
  });
