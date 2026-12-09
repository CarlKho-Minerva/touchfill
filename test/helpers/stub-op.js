#!/usr/bin/env node
// TEST ONLY. Stands in for 1Password's op CLI with its JSON shapes (CLI 2.x). Records every call,
// and whether a service account token was set, never the token itself.
import { readFileSync, appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const vault = JSON.parse(readFileSync(process.env.STUB_VAULT, "utf8"));
const token = process.env.OP_SERVICE_ACCOUNT_TOKEN || "";
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: args, hasToken: !!token, tokenOk: token === process.env.STUB_TOKEN }) + "\n");
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const inVault = (i) => !opt("--vault") || (i.vault || "Agents") === opt("--vault");
const listed = (i) => ({
  id: i.id, title: i.title, version: 1, vault: { id: "vvvvvvvvvvvvvvvvvvvvvvvvvv", name: i.vault || "Agents" },
  category: "LOGIN", additional_information: i.username, urls: i.urls.map((href, n) => ({ label: "website", primary: n === 0, href })),
});
const full = (i) => ({
  ...listed(i),
  fields: [
    { id: "username", type: "STRING", purpose: "USERNAME", label: "username", value: i.username },
    { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: i.password },
    ...(i.totp ? [{ id: "otpabc", type: "OTP", label: "one-time password", value: "otpauth://totp/x?secret=ABC", ...(i.totpInline === false ? {} : { totp: i.totp }) }] : []),
  ],
});
if (args[0] === "account" && args[1] === "list") {
  console.log(JSON.stringify(vault.accounts ?? [{ url: "my.1password.com", email: "test@example.com", user_uuid: "U", account_uuid: "A" }]));
} else if (args[0] === "whoami") {
  if (!token || token !== process.env.STUB_TOKEN) { console.error("[ERROR] 2026/12/08 invalid service account token"); process.exit(1); }
  console.log(JSON.stringify({ user_type: "SERVICE_ACCOUNT" }));
} else if (args[0] === "item" && args[1] === "list") {
  console.log(JSON.stringify(vault.items.filter(inVault).map(listed)));
} else if (args[0] === "item" && args[1] === "get") {
  const i = vault.items.filter(inVault).find((x) => x.id === args[2]);
  if (!i) { console.error(`[ERROR] 2026/12/08 "${args[2]}" isn't an item.`); process.exit(1); }
  if (args.includes("--otp")) { if (!i.totp) { console.error("[ERROR] no OTP"); process.exit(1); } console.log(i.totp); }
  else console.log(JSON.stringify(full(i)));
} else { console.error("[ERROR] unknown command"); process.exit(2); }
