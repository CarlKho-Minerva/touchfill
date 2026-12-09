#!/usr/bin/env node
// TEST ONLY. Stands in for Proton's pass-cli, with the same JSON shapes (checked against pass-cli 2.7.0
// on 2026-12-08: `item list` gives ids and titles only; `item view` gives the whole item). It records
// every call (arguments and the reason variable) so tests can check what blindfill passed.
import { readFileSync, appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const vault = JSON.parse(readFileSync(process.env.STUB_VAULT, "utf8"));
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: args, reason: process.env.PROTON_PASS_AGENT_REASON || null, sessionDir: process.env.PROTON_PASS_SESSION_DIR || null }) + "\n");
const flag = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); if (a) return a.split("=").slice(1).join("="); const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const find = () => vault.items.find((i) => i.id === flag("item-id"));
if (args[0] === "item" && args[1] === "list") {
  console.log(JSON.stringify({ items: vault.items.map((i) => ({ id: i.id, share_id: "s1", vault_id: "v1", state: "Active", flags: [], create_time: "t", modify_time: i.modified || "m1", title: i.title, item_type: "login" })), folders: [] }));
} else if (args[0] === "item" && args[1] === "view") {
  const i = find();
  if (!i) { console.error("Error: item not found"); process.exit(1); }
  console.log(JSON.stringify({ item: { id: i.id, content: { title: i.title, content: { Login: { username: i.username, email: "", password: i.password, urls: i.urls, totp_uri: i.totp ? "otpauth://totp/x?secret=ABC" : "" } } } } }));
} else if (args[0] === "item" && args[1] === "totp") {
  const i = find();
  if (!i || !i.totp) { console.error("Error: no totp"); process.exit(1); }
  console.log(JSON.stringify({ code: i.totp }));
} else {
  console.error(`Error: stub does not know ${args.join(" ")}`);
  process.exit(2);
}
