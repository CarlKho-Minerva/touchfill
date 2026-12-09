#!/usr/bin/env node
// TEST ONLY. Stands in for Proton's pass-cli, with the same JSON shapes (checked against pass-cli 2.7.0
// on 2026-12-08: `item list` gives ids and titles only; `item view` gives the whole item). It records
// every call (arguments and the reason variable) so tests can check what touchfill passed.
import { readFileSync, appendFileSync, writeFileSync, rmSync, renameSync } from "node:fs";
const args = process.argv.slice(2);
const vault = process.env.STUB_VAULT ? JSON.parse(readFileSync(process.env.STUB_VAULT, "utf8")) : { items: [] };
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: args, reason: process.env.PROTON_PASS_AGENT_REASON || null, sessionDir: process.env.PROTON_PASS_SESSION_DIR || null, tokenSet: !!process.env.PROTON_PASS_PERSONAL_ACCESS_TOKEN }) + "\n");
// Sessions, only when a test sets STUB_SESSION (a file standing for the agent's logged-in session).
// Proton ends agent sessions after 2 hours; STUB_SESSION_USES ends one after that many commands.
const sessionFile = process.env.STUB_SESSION;
// Several stand-ins run at once (touchfill reads four items side by side), so the session file is
// replaced in one step: a plain write let another copy read it half-written and fail for no reason
// Proton would ever give (the re-login test failed about one run in six, 2026-12-09).
const saveSession = (st) => { const tmp = `${sessionFile}.${process.pid}`; writeFileSync(tmp, JSON.stringify(st)); renameSync(tmp, sessionFile); };
// STUB_SLOW_FAIL_ITEM: a read of that item that finds the session gone reports it late, after any
// re-login started by the other reads has finished.
const failLate = () => { if (process.env.STUB_SLOW_FAIL_ITEM && args.includes(`--item-id=${process.env.STUB_SLOW_FAIL_ITEM}`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); };
if (sessionFile) {
  const token = process.env.STUB_TOKEN;
  const ownSession = !process.env.PROTON_PASS_SESSION_DIR; // the person's own CLI session, not an agent's
  if (args[0] === "login") {
    if (process.env.PROTON_PASS_PERSONAL_ACCESS_TOKEN !== token || args.includes("--pat")) { console.error("Error: Invalid personal access token"); process.exit(1); }
    saveSession({ uses: 0, gen: 1 }); // gen 1: a session touchfill made
    console.log("Successfully logged in as personal access token: touchfill");
    process.exit(0);
  }
  if (args[0] === "logout") { rmSync(sessionFile, { force: true }); process.exit(0); }
  if (args[0] === "agent" && (args[1] === "create" || args[1] === "renew")) {
    if (!ownSession) { console.error("Error: Could not perform operation. Reason: NotAllowed"); process.exit(1); }
    if (args[1] === "create" && process.env.STUB_AGENT_EXISTS) { console.error("Error: an agent with this name already exists"); process.exit(1); }
    console.log(JSON.stringify({ token: `PROTON_PASS_PERSONAL_ACCESS_TOKEN=${token}`, instruction: "Log in with PROTON_PASS_PERSONAL_ACCESS_TOKEN set." }, null, 2));
    process.exit(0);
  }
  // The file can vanish between a check and the read when another copy ends the session, so a failed
  // read means no session, as real pass-cli would say (it crashed the stand-in 1 run in 10, 2026-12-09).
  let st = null;
  try { st = JSON.parse(readFileSync(sessionFile, "utf8")); } catch { /* none, or just removed */ }
  if (!st) {
    failLate();
    console.error("\u001b[2m2026-12-09T04:38:34Z\u001b[0m \u001b[31mERROR\u001b[0m Command is not logout there is no session");
    console.error("Error: This operation requires an authenticated client");
    process.exit(1);
  }
  st.uses += 1;
  // STUB_SESSION_USES ends only the session a test planted (gen 0), never one touchfill made.
  // STUB_ALWAYS_GONE ends every session, even one made a moment ago (a token Proton keeps refusing).
  if (process.env.STUB_ALWAYS_GONE || (process.env.STUB_SESSION_USES && !st.gen && st.uses > Number(process.env.STUB_SESSION_USES))) {
    // Proton ending the old session never ends a newer one another copy has just logged in.
    let cur = null;
    try { cur = JSON.parse(readFileSync(sessionFile, "utf8")); } catch { /* already gone */ }
    if (cur && (process.env.STUB_ALWAYS_GONE || !cur.gen)) rmSync(sessionFile, { force: true });
    failLate();
    console.error("Error: This operation requires an authenticated client");
    process.exit(1);
  }
  // Only a planted session counts its uses. Writing back one touchfill made could put back an older
  // copy over a login another copy has just made.
  if (!st.gen) saveSession(st);
}
// STUB_FAIL_WITH: every read fails with this error, which is not about the session.
if (process.env.STUB_FAIL_WITH && args[0] === "item") { console.error(process.env.STUB_FAIL_WITH); process.exit(1); }
const flag = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); if (a) return a.split("=").slice(1).join("="); const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const find = () => vault.items.find((i) => i.id === flag("item-id"));
if (args[0] === "item" && args[1] === "list") {
  console.log(JSON.stringify({ items: vault.items.map((i) => ({ id: i.id, share_id: "s1", vault_id: "v1", state: "Active", flags: [], create_time: "t", modify_time: i.modified || "m1", title: i.title, item_type: "login" })), folders: [] }));
} else if (args[0] === "item" && args[1] === "view") {
  // STUB_FAIL_VIEW_ITEM: opening that one item fails for a reason that is not about the session.
  if (process.env.STUB_FAIL_VIEW_ITEM && flag("item-id") === process.env.STUB_FAIL_VIEW_ITEM) { console.error("Error: network unreachable"); process.exit(1); }
  const i = find();
  if (!i) { console.error("Error: item not found"); process.exit(1); }
  console.log(JSON.stringify({ item: { id: i.id, content: { title: i.title, content: { Login: { username: i.username, email: "", password: i.password, urls: i.urls, totp_uri: i.totp ? "otpauth://totp/x?secret=ABC" : "" } } } } }));
} else if (args[0] === "item" && args[1] === "create" && args[2] === "login") {
  // An agent's session can read a vault but not add to it (the demo setup must use the person's own).
  if (process.env.PROTON_PASS_SESSION_DIR) { console.error("Error: Could not perform operation. Reason: NotAllowed"); process.exit(1); }
  const t = flag("from-template") === "-" ? JSON.parse(readFileSync(0, "utf8")) : { title: flag("title"), username: flag("username"), password: flag("password"), urls: [flag("url")].filter(Boolean) };
  const id = `made-${vault.items.length + 1}`;
  vault.items.push({ id, title: t.title, username: t.username || t.email || "", password: t.password, urls: t.urls || [], vaultName: flag("vault-name") });
  if (process.env.STUB_VAULT) writeFileSync(process.env.STUB_VAULT, JSON.stringify(vault));
  console.log(id);
} else if (args[0] === "item" && args[1] === "totp") {
  const i = find();
  if (!i || !i.totp) { console.error("Error: no totp"); process.exit(1); }
  console.log(JSON.stringify({ code: i.totp }));
} else {
  console.error(`Error: stub does not know ${args.join(" ")}`);
  process.exit(2);
}
