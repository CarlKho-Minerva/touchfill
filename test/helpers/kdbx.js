// TEST ONLY. Make a real KeePassXC database (key file only, no password) with test entries.
// Passwords are typed into keepassxc-cli on stdin, the same way blindfill reads them.

import { spawnSync } from "node:child_process";
import { join } from "node:path";

export function keepassxcCli() {
  const bin = process.env.KEEPASSXC_CLI || "keepassxc-cli";
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? bin : null;
}

export function makeKdbx(dir, entries) {
  const bin = keepassxcCli();
  if (!bin) throw new Error("keepassxc-cli not installed");
  const db = join(dir, "test.kdbx");
  const keyFile = join(dir, "test.keyx");
  let r = spawnSync(bin, ["db-create", "-q", "--set-key-file", keyFile, db], { encoding: "utf8", input: "" });
  if (r.status !== 0) throw new Error(`db-create failed: ${r.stderr}`);
  for (const e of entries) {
    r = spawnSync(bin, ["add", "-q", "-k", keyFile, "--no-password", "-u", e.username, "--url", e.url, "-p", db, e.title], {
      encoding: "utf8", input: `${e.password}\n${e.password}\n`,
    });
    if (r.status !== 0) throw new Error(`add failed: ${r.stderr}`);
  }
  return { bin, db, keyFile };
}
