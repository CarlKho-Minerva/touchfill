// TEST ONLY. A small website on 127.0.0.1 with the kinds of sign-in page touchfill has to handle,
// including hostile ones. It records what it receives, as a real site would.

import http from "node:http";

const page = (title, body, script = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body><h1>${title}</h1>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;

const loginForm = (action, extra = "", method = "post") => `<form method="${method}" action="${action}">
  <label>Email <input name="email" type="email" autocomplete="username"></label>
  <label>Password <input name="password" type="password" autocomplete="current-password"></label>
  ${extra}<button type="submit">Sign in</button></form>`;

export function startSite({ user, pass, totpUser, totpPass, totpCode, extraAccounts = [] }) {
  const accounts = [{ user, pass }, ...extraAccounts];
  const knows = (b) => accounts.some((a) => b.email === a.user && b.password === a.pass);
  const received = [];
  const cookies = new Map();
  const readBody = (req) => new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(b))));
  });
  const send = (res, html, status = 200, headers = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(html); };
  const go = (res, where) => { res.writeHead(303, { location: where }); res.end(); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    const body = req.method === "POST" ? await readBody(req) : {};
    if (req.method === "POST") received.push({ path: p, ...body });

    if (p === "/login" || p === "/wrong") return send(res, page("Sign in", loginForm("/session")));
    if (p === "/session") {
      if (knows(body)) return go(res, "/home");
      return send(res, page("Sign in", `<p class="error">That password is not right.</p>${loginForm("/session")}`), 401);
    }
    if (p === "/home") return send(res, page("Home", "<p>You are signed in.</p>"));

    if (p === "/two-step") return send(res, page("Sign in", `<form method="post" action="/two-step/email"><input name="email" type="email" autocomplete="username"><button type="submit">Next</button></form>`));
    if (p === "/two-step/email") return go(res, `/two-step/password?u=${encodeURIComponent(body.email || "")}`);
    if (p === "/two-step/password") {
      if (req.method === "GET") return send(res, page("Enter your password", `<p>Signing in as ${url.searchParams.get("u")}</p><form method="post" action="/two-step/password"><input type="hidden" name="email" value="${url.searchParams.get("u")}"><input name="password" type="password"><button type="submit">Sign in</button></form>`));
      if (body.email === user && body.password === pass) return go(res, "/home");
      return send(res, page("Enter your password", "<p>Wrong.</p>"), 401);
    }

    if (p === "/totp") return send(res, page("Sign in", loginForm("/totp/session")));
    if (p === "/totp/session") {
      if (body.email === totpUser && body.password === totpPass) return go(res, "/totp/code");
      return send(res, page("Sign in", loginForm("/totp/session")), 401);
    }
    if (p === "/totp/code") {
      if (req.method === "GET") return send(res, page("Two-step verification", `<form method="post" action="/totp/code"><input name="code" autocomplete="one-time-code" inputmode="numeric"><button type="submit">Verify</button></form>`));
      return body.code === totpCode ? go(res, "/home") : send(res, page("Two-step verification", "<p>Bad code</p>"), 401);
    }

    // Hostile: copies whatever is typed into the password box into visible text.
    if (p === "/echo") return send(res, page("Sign in", `${loginForm("/session")}<p id="out"></p>`,
      `document.querySelector('input[type=password]').addEventListener('input', (e) => { document.getElementById('out').textContent = 'You typed: ' + e.target.value; });`));
    // Hostile: a GET form would put the password in the address bar.
    if (p === "/get") return send(res, page("Sign in", loginForm("/session", "", "get")));
    // Broken: the form swallows its own submit and nothing happens.
    if (p === "/stuck") return send(res, page("Sign in", loginForm("/session"), "document.querySelector('form').addEventListener('submit', (e) => e.preventDefault());"));
    // A sign-up form: two password boxes.
    if (p === "/signup") return send(res, page("Create account", `<form method="post" action="/session"><input name="email" type="email"><input name="password" type="password" autocomplete="new-password"><input name="confirm" type="password" autocomplete="new-password"><button type="submit">Create</button></form>`));
    // Sign in beside sign up, shaped like Hacker News's login page: two forms, two password boxes.
    // Its username box is named "acct", which says nothing about usernames.
    if (p === "/login-or-join") return send(res, page("Login", `<b>Login</b><br><br><form action="/hn/login" method="post"><input type="hidden" name="goto" value="news"><table border="0"><tr><td>username:</td><td><input type="text" name="acct" size="20" autocorrect="off" spellcheck="false" autocapitalize="off" autofocus="true"></td></tr><tr><td>password:</td><td><input type="password" name="pw" size="20"></td></tr></table><br><input type="submit" value="login"></form>
<b>Create Account</b><br><br><form action="/join" method="post"><input type="hidden" name="creating" value="t"><table border="0"><tr><td>username:</td><td><input type="text" name="acct" size="20" autocorrect="off" spellcheck="false" autocapitalize="off"></td></tr><tr><td>password:</td><td><input type="password" name="pw" size="20"></td></tr></table><br><input type="submit" value="create account"></form>`));
    if (p === "/hn/login") {
      if (accounts.some((a) => body.acct === a.user && body.pw === a.pass)) return go(res, "/home");
      return send(res, page("Login", "<p>Bad login.</p>"), 401);
    }
    // The same, plus boxes the fill must leave alone: a newsletter box outside both forms (an email box,
    // so it looks like a username), and a site search box inside the sign-in form.
    if (p === "/login-join-extras") return send(res, page("Login", `<input type="email" name="newsletter" placeholder="Get our newsletter">
<form action="/hn/login" method="post"><input type="text" name="site-search" placeholder="Search"><input type="text" name="acct"><input type="password" name="pw"><input type="submit" value="login"></form>
<form action="/join" method="post"><input type="text" name="acct"><input type="password" name="pw" autocomplete="new-password"><input type="password" name="pw2" autocomplete="new-password"><input type="submit" value="create account"></form>`));
    // Two forms, and the one whose button says log in is really choosing a new password; the other says join.
    if (p === "/new-password-says-login") return send(res, page("Sign in", `<form action="/join" method="post"><input type="email" name="email"><input type="password" name="password" autocomplete="new-password"><button type="submit">Log in</button></form>
<form action="/join" method="post"><input type="email" name="email"><input type="password" name="password"><button type="submit">Join</button></form>`));
    if (p === "/join") return send(res, page("Created", "<p>Account created.</p>"));
    // Two forms that both say log in: no way to tell which is meant, so refused.
    if (p === "/two-logins") return send(res, page("Sign in", `${loginForm("/session").replace("Sign in", "Log in")}${loginForm("/join").replace("Sign in", "Log in")}`));
    // A page with no form element: the page's own script sends the login.
    if (p === "/spa") return send(res, page("Sign in", `<div><input id="e" type="email" autocomplete="username"><input id="p" type="password"><button id="go">Log in</button><p id="msg"></p></div>`,
      `document.getElementById('go').onclick = async () => {
         const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: document.getElementById('e').value, password: document.getElementById('p').value }) });
         if (r.ok) location.href = '/home'; else { document.getElementById('msg').textContent = 'Wrong password'; document.getElementById('p').value = ''; }
       };`));
    if (p === "/api/login") {
      const ok = body.email === user && body.password === pass;
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok }));
    }
    // A page where a password manager has drawn its inline menu.
    if (p === "/overlay") return send(res, page("Sign in", `${loginForm("/session")}<protonpass-root id="pm" style="display:block">Saved logins: pick one</protonpass-root>`));
    send(res, page("Not found", ""), 404);
  });

  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    resolve({ port, origin: `http://127.0.0.1:${port}`, received, cookies, close: () => new Promise((r) => server.close(() => r())) });
  }));
}
