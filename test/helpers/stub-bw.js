#!/usr/bin/env node
// TEST ONLY. Stands in for Bitwarden's bw CLI with its JSON shapes. Records every call.
import { readFileSync, appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const vault = JSON.parse(readFileSync(process.env.STUB_VAULT, "utf8"));
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: args, hasSession: !!process.env.BW_SESSION, noInteraction: process.env.BW_NOINTERACTION || null }) + "\n");
const full = (i) => ({ object: "item", id: i.id, type: 1, name: i.title, login: { username: i.username, password: i.password, totp: i.totp ? "otpauth://totp/x?secret=ABC" : null, uris: i.urls.map((uri) => ({ match: null, uri })) } });
if (args[0] === "status") console.log(JSON.stringify({ status: process.env.BW_SESSION ? "unlocked" : "locked" }));
else if (args[0] === "list" && args[1] === "items") {
  const url = args[args.indexOf("--url") + 1] || "";
  const host = new URL(url).hostname;
  console.log(JSON.stringify(vault.items.filter((i) => i.urls.some((u) => u.includes(host))).map(full)));
} else if (args[0] === "get" && args[1] === "item") {
  const i = vault.items.find((x) => x.id === args[2]);
  if (!i) { console.error("Not found."); process.exit(1); }
  console.log(JSON.stringify(full(i)));
} else if (args[0] === "get" && args[1] === "totp") {
  const i = vault.items.find((x) => x.id === args[2]);
  if (!i || !i.totp) { console.error("No TOTP available for this login."); process.exit(1); }
  console.log(i.totp);
} else { console.error("unknown"); process.exit(2); }
