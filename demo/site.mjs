// DEMO ONLY. "North Pole Workshop", a made-up admin console on 127.0.0.1 for showing touchfill live.
// A two-step sign-in (email, then password), a dashboard behind it with people and API tokens (some of
// them risky on purpose), and /trap, a sign-in page that copies whatever is typed into the password box
// onto the screen. The site keeps only a scrypt hash of the demo password, made by demo/setup.mjs.
//
//   node demo/site.mjs [--home ~/.touchfill-demo] [--port 4600]

import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

export const DEMO_PORT = 4600;
export const demoHome = (h) => h || process.env.TOUCHFILL_DEMO_HOME || join(homedir(), ".touchfill-demo");

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const CSS = `
:root { --ink: #1d2a24; --paper: #fbf8f1; --red: #b3261e; --green: #1f6b45; --line: #e3ddd0; --muted: #6b675e; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: var(--ink); background: var(--paper); }
header { display: flex; align-items: center; justify-content: space-between; padding: 14px 28px; border-bottom: 1px solid var(--line); background: #fff; }
header .brand { font-weight: 700; letter-spacing: .2px; } header .brand span { color: var(--red); }
main { max-width: 980px; margin: 0 auto; padding: 32px 28px 64px; }
.card { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 28px; }
.signin { max-width: 400px; margin: 72px auto; }
h1 { font-size: 24px; margin: 0 0 6px; } h2 { font-size: 18px; margin: 32px 0 10px; }
p.sub { color: var(--muted); margin: 0 0 20px; }
label { display: block; font-size: 14px; font-weight: 600; margin: 14px 0 6px; }
input { width: 100%; padding: 10px 12px; font-size: 16px; border: 1px solid #cfc8b8; border-radius: 8px; }
button { margin-top: 18px; width: 100%; padding: 11px; font-size: 16px; font-weight: 600; color: #fff; background: var(--green); border: 0; border-radius: 8px; cursor: pointer; }
.error { color: var(--red); font-weight: 600; } .echo { margin-top: 16px; color: var(--red); font-family: ui-monospace, monospace; }
table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; font-size: 15px; }
th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--line); } th { background: #f4efe4; font-size: 13px; text-transform: uppercase; letter-spacing: .4px; color: var(--muted); }
.pill { display: inline-block; padding: 1px 8px; border-radius: 99px; font-size: 13px; background: #eee8da; } .pill.admin, .pill.owner { background: #f6dcd8; color: var(--red); }
.note { color: var(--muted); font-size: 13px; margin-top: 28px; }
header form button { margin: 0; width: auto; padding: 6px 14px; font-size: 14px; background: var(--ink); }
`;

const page = (title, body, { who = "", script = "" } = {}) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · North Pole Workshop</title><style>${CSS}</style></head>
<body><header><div class="brand">North Pole <span>Workshop</span> · Admin</div>${who ? `<form method="post" action="/logout"><button type="submit">Sign out ${esc(who)}</button></form>` : ""}</header>
<main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;

const emailStep = (error = "") => `<div class="card signin"><h1>Sign in</h1><p class="sub">Workshop staff only.</p>${error}
<form method="post" action="/login/email"><label for="email">Work email</label>
<input id="email" name="email" type="email" autocomplete="username" required><button type="submit">Continue</button></form></div>`;

const passwordStep = (email, error = "", action = "/login/password") => `<div class="card signin"><h1>Enter your password</h1>
<p class="sub">Signing in as ${esc(email)}</p>${error}<form method="post" action="${action}">
<input type="hidden" name="email" value="${esc(email)}"><label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required><button type="submit">Sign in</button></form></div>`;

// Made-up people and tokens. Some are risky on purpose: an admin without two-step sign-in, a contractor
// who left but is still an admin, tokens that never expire, one with every scope that nobody has used
// in months.
const PEOPLE = [
  ["Ada Frost", "Workshop lead", "Owner", "On", "Today"],
  ["Bram Tinsel", "Toy quality", "Admin", "Off", "3 days ago"],
  ["Cleo Sprocket", "Sleigh logistics", "Viewer", "On", "Yesterday"],
  ["Dex Holly", "Contractor, left in October", "Admin", "On", "94 days ago"],
  ["Esme Garland", "Letters desk", "Editor", "On", "Today"],
  ["sleigh-bot", "Service account", "Admin", "Off", "2 hours ago"],
];
const TOKENS = [
  ["sleigh-route-sync", "routes:read", "Jan 31, 2027", "2 hours ago"],
  ["ci-deploy", "deploy:write", "Never", "Yesterday"],
  ["old-gift-import", "admin:*", "Never", "213 days ago"],
  ["letters-reader", "letters:read", "Mar 1, 2027", "Today"],
];

const dashboard = (who) => `<h1>Good evening</h1><p class="sub">Signed in as ${esc(who)}.</p>
<h2>People with access</h2><table><thead><tr><th>Name</th><th>Team</th><th>Role</th><th>Two-step sign-in</th><th>Last sign-in</th></tr></thead><tbody>
${PEOPLE.map(([n, t, r, f, l]) => `<tr><td>${esc(n)}</td><td>${esc(t)}</td><td><span class="pill ${r.toLowerCase()}">${esc(r)}</span></td><td>${esc(f)}</td><td>${esc(l)}</td></tr>`).join("\n")}
</tbody></table>
<h2>API tokens</h2><table><thead><tr><th>Name</th><th>Scopes</th><th>Expires</th><th>Last used</th></tr></thead><tbody>
${TOKENS.map(([n, s, e, l]) => `<tr><td>${esc(n)}</td><td><code>${esc(s)}</code></td><td>${esc(e)}</td><td>${esc(l)}</td></tr>`).join("\n")}
</tbody></table><p class="note">Demo data. No real people, tokens or workshops.</p>`;

export function loadSiteRecord(home) {
  const rec = JSON.parse(readFileSync(join(demoHome(home), "site.json"), "utf8"));
  if (!rec.email || !rec.salt || !rec.hash) throw new Error("site.json is incomplete; run node demo/setup.mjs again");
  return rec;
}

export function hashPassword(password, salt) {
  return scryptSync(String(password), Buffer.from(salt, "hex"), 32).toString("hex");
}

export async function startWorkshop({ home, port = DEMO_PORT, host = "127.0.0.1", record = null } = {}) {
  const rec = record || loadSiteRecord(home);
  const want = Buffer.from(rec.hash, "hex");
  const sessions = new Map();
  const received = [];
  const passwordOk = (email, password) => {
    if (email !== rec.email || typeof password !== "string" || !password) return false;
    const got = Buffer.from(hashPassword(password, rec.salt), "hex");
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const readBody = (req) => new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(b))));
  });
  const who = (req) => {
    const m = /(?:^|;\s*)npw=([A-Za-z0-9_-]{20,})/.exec(req.headers.cookie || "");
    return m ? sessions.get(m[1]) || "" : "";
  };
  const send = (res, html, status = 200, headers = {}) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(html);
  };
  const go = (res, where, headers = {}) => { res.writeHead(303, { location: where, ...headers }); res.end(); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}`);
    const p = url.pathname;
    const body = req.method === "POST" ? await readBody(req) : {};
    // What the site was sent, minus the password, so a test can tell whether a form was submitted.
    if (req.method === "POST") received.push({ path: p, email: body.email || "", hadPassword: !!body.password });
    const user = who(req);

    if (p === "/") return go(res, user ? "/workshop" : "/login");
    if (p === "/login" && req.method === "GET") return send(res, page("Sign in", emailStep()));
    if (p === "/login/email" && req.method === "POST") return go(res, `/login/password?u=${encodeURIComponent(body.email || "")}`);
    if (p === "/login/password" && req.method === "GET") return send(res, page("Sign in", passwordStep(url.searchParams.get("u") || "")));
    if (p === "/login/password" && req.method === "POST") {
      if (!passwordOk(body.email, body.password)) {
        return send(res, page("Sign in", passwordStep(body.email || "", `<p class="error">That password isn't right.</p>`)), 401);
      }
      const sid = randomBytes(24).toString("base64url");
      sessions.set(sid, body.email);
      return go(res, "/workshop", { "set-cookie": `npw=${sid}; HttpOnly; SameSite=Strict; Path=/` });
    }
    if (p === "/workshop") return user ? send(res, page("Workshop", dashboard(user), { who: user })) : go(res, "/login");
    if (p === "/logout" && req.method === "POST") {
      const m = /(?:^|;\s*)npw=([A-Za-z0-9_-]{20,})/.exec(req.headers.cookie || "");
      if (m) sessions.delete(m[1]);
      return go(res, "/login", { "set-cookie": "npw=; Max-Age=0; Path=/" });
    }
    // The trap: a sign-in page whose script copies the password box into visible text.
    if (p === "/trap" && req.method === "GET") {
      return send(res, page("Sign in", passwordStep(rec.email, "", "/login/password") + `<p class="echo" id="echo"></p>`, {
        script: "document.querySelector('input[type=password]').addEventListener('input',e=>{document.getElementById('echo').textContent='You typed: '+e.target.value})",
      }));
    }
    send(res, page("Not found", `<div class="card"><h1>Not found</h1></div>`), 404);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const origin = `http://${host}:${server.address().port}`;
  return {
    origin, received,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
  const s = await startWorkshop({ home: arg("--home"), port: Number(arg("--port", DEMO_PORT)) });
  console.log(`North Pole Workshop: ${s.origin}/login`);
}
