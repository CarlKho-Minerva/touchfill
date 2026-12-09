// install-launchd writes a job that can find the password managers' tools: launchd's own PATH has
// no Homebrew, so without the installing shell's PATH the broker could not run pass-cli at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tempHome, rmrf } from "../helpers/util.js";

const CLI = fileURLToPath(new URL("../../bin/touchfill.js", import.meta.url));

test("install-launchd gives the broker the installing shell's PATH and touchfill home", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  const home = tempHome("tf-launchd-");
  try {
    const tfHome = join(home, "touch & fill");
    const PATH = `/opt/homebrew/bin:${join(home, "a<b>")}:/usr/bin:/bin`;
    const out = spawnSync(process.execPath, [CLI, "install-launchd"], { env: { ...process.env, HOME: home, TOUCHFILL_HOME: tfHome, PATH }, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    const plistPath = join(home, "Library", "LaunchAgents", "com.touchfill.broker.plist");
    const plist = readFileSync(plistPath, "utf8");
    assert.ok(plist.includes("<key>EnvironmentVariables</key>"));
    assert.ok(plist.includes(`<key>PATH</key><string>/opt/homebrew/bin:${join(home, "a&lt;b&gt;")}:/usr/bin:/bin</string>`), plist);
    assert.ok(plist.includes(`<key>TOUCHFILL_HOME</key><string>${join(home, "touch &amp; fill")}</string>`), plist);
    // macOS's own parser accepts it, and reads the values back unescaped.
    const lint = spawnSync("plutil", ["-extract", "EnvironmentVariables.PATH", "raw", plistPath], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stderr);
    assert.equal(lint.stdout.trim(), PATH);
  } finally {
    rmrf(home);
  }
});
