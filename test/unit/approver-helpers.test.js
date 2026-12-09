// The real approval helpers, built and asked only whether a prompt is possible. The probe never
// shows a prompt and never approves anything; a person's finger is the only way to "approve".

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { ensureMacHelper, macosApprover } from "../../src/approvers/macos.js";
import { tempHome, rmrf } from "../helpers/util.js";

const hasSwift = process.platform === "darwin" && spawnSync("swiftc", ["--version"]).status === 0;

test("macOS: the Touch ID helper compiles, and its probe answers without showing a prompt",
  { skip: !hasSwift && "needs macOS with swiftc", timeout: 600_000 },
  async () => {
    const home = tempHome("bf-mac-");
    try {
      const bin = await ensureMacHelper(home);
      assert.ok(bin.includes("blindfill-approve-"));
      assert.equal(await ensureMacHelper(home), bin, "built once, then reused");
      const p = await macosApprover({ home, approval: { macos: "biometrics" } }).probe();
      assert.equal(typeof p.available, "boolean");
      // A login request with no person present must come back as anything but approve.
      const a = await macosApprover({ home, approval: { macos: "biometrics" } }).ask({
        kind: "login", agent: "test", site: "example.com", reason: "probe", candidates: [], timeoutMs: 3000,
      });
      assert.notEqual(a.decision, "approve");
    } finally {
      rmrf(home);
    }
  });

test("Windows: the Windows Hello probe answers without a prompt, and an empty request is never approved",
  { skip: process.platform !== "win32" && "needs Windows", timeout: 120_000 },
  async () => {
    const { windowsApprover } = await import("../../src/approvers/windows.js");
    const p = await windowsApprover({}).probe();
    assert.equal(typeof p.available, "boolean");
    const a = await windowsApprover({}).ask({
      kind: "login", agent: "test", site: "example.com", reason: "probe", candidates: [], timeoutMs: 5000,
    });
    assert.notEqual(a.decision, "approve");
  });
