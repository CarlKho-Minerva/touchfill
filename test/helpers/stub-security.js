#!/usr/bin/env node
// TEST ONLY. Stands in for macOS's `security` tool: `security -i` reads one add-generic-password line
// on stdin (as touchfill sends it), and find-generic-password -w prints what was stored. Every call's
// arguments are recorded so tests can check the token never went on a command line.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const store = process.env.STUB_KEYCHAIN;
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: "security", argv: args }) + "\n");
const items = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {};
if (args[0] === "-i") {
  if (process.env.STUB_KEYCHAIN_LOCKED) { console.error("security: SecKeychainItemCreateFromContent (<default>): User interaction is not allowed."); console.error("add-generic-password: returned -25308"); process.exit(36); }
  const line = readFileSync(0, "utf8");
  const m = /^add-generic-password -U -a (\S+) -s (\S+) -w "([^"]*)"\n$/.exec(line);
  if (!m) { console.error("stub security: could not read the line it was given"); process.exit(1); }
  items[`${m[2]}/${m[1]}`] = m[3];
  writeFileSync(store, JSON.stringify(items));
  process.exit(0);
}
if (args[0] === "find-generic-password") {
  const flag = (f) => args[args.indexOf(f) + 1];
  const v = items[`${flag("-s")}/${flag("-a")}`];
  if (v === undefined) { console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."); process.exit(44); }
  console.log(v);
  process.exit(0);
}
console.error(`stub security does not know ${args.join(" ")}`);
process.exit(2);
