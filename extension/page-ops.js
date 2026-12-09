// Code that runs inside the web page, in the extension's isolated world (page scripts cannot see
// its variables). chrome.scripting.executeScript sends this one function's source to the page, so it
// must not use anything from outside its own body.
//
// Operations:
//   fill   find the login fields, write the values, check nothing leaked, submit the form
//   probe  report where the page is after a submit (same document? our values still in fields?)
//   check  look for a secret anywhere it should not be (text, attributes, other fields, the address)
//   scrub  remove a secret from wherever check found it
//   clear  empty every field this extension filled
//
// Nothing here keeps a secret after it returns: only references to the elements it filled.

export function pageOp(op, a) {
  const S = (globalThis.__touchfill ||= { filled: [], mark: "" });

  const visible = (el) => {
    if (!el || !el.isConnected || el.disabled || el.readOnly) return false;
    if (el.type === "hidden") return false;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) return false;
    return el.getClientRects().length > 0;
  };
  const inputs = () => [...document.querySelectorAll("input")].filter(visible);
  const label = (el) => [el.name, el.id, el.getAttribute("autocomplete"), el.getAttribute("aria-label"), el.placeholder].join(" ").toLowerCase();
  const isUser = (el) => ["text", "email", "tel", ""].includes(el.type) &&
    (/\b(username|email)\b/.test(el.getAttribute("autocomplete") || "") || el.type === "email" || /user|e-?mail|login|account|identifier|signin/.test(label(el)));
  const isTotp = (el) => ["text", "tel", "number", "password", ""].includes(el.type) &&
    ((el.getAttribute("autocomplete") || "") === "one-time-code" || /\botp\b|totp|2fa|mfa|one.?time|verification|auth.?code|security.?code|\bcode\b|token/.test(label(el)));

  const setValue = (el, v) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    el.focus();
    setter.call(el, v);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const clearFilled = () => {
    let n = 0;
    for (const el of S.filled) {
      if (el && el.isConnected && el.value) { setValue(el, ""); n++; }
    }
    S.filled = [];
    try { document.activeElement && document.activeElement.blur(); } catch { /* ignore */ }
    return n;
  };

  // Where could a secret be seen by someone reading the page? Everywhere except the fields we filled.
  const findExposure = (secrets, exclude) => {
    const found = [];
    const list = secrets.filter((s) => typeof s === "string" && s.length >= 4);
    if (!list.length) return found;
    const has = (text) => typeof text === "string" && list.some((s) => text.includes(s));
    if (has(location.href) || has(decodeURIComponentSafe(location.href))) found.push("address");
    if (has(document.title)) found.push("title");
    if (document.body && has(document.body.innerText)) found.push("text");
    for (const el of document.querySelectorAll("input, textarea, select")) {
      if (exclude.includes(el)) continue;
      if (has(el.value)) { found.push("field"); break; }
    }
    for (const el of document.querySelectorAll("*")) {
      for (const at of el.attributes) {
        if (has(at.value)) { found.push("attribute"); break; }
      }
      if (found.includes("attribute")) break;
    }
    return found;
  };
  function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

  const scrub = (secrets) => {
    const list = secrets.filter((s) => typeof s === "string" && s.length >= 4);
    const mask = (t) => { let o = t; for (const s of list) o = o.split(s).join("••••"); return o; };
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (list.some((s) => n.nodeValue.includes(s))) n.nodeValue = mask(n.nodeValue);
    for (const el of document.querySelectorAll("input, textarea")) if (list.some((s) => el.value.includes(s))) setValue(el, "");
    for (const el of document.querySelectorAll("*")) for (const at of [...el.attributes]) if (list.some((s) => at.value.includes(s))) el.setAttribute(at.name, "");
    if (list.some((s) => document.title.includes(s))) document.title = mask(document.title);
    if (list.some((s) => location.href.includes(s) || decodeURIComponentSafe(location.href).includes(s))) {
      try { history.replaceState(null, "", location.pathname); } catch { /* ignore */ }
    }
    return true;
  };

  const submitFor = (field) => {
    const words = /sign ?in|log ?in|next|continue|submit|verify|confirm|weiter|suivant|anmelden|entrar/i;
    const form = field.form;
    if (form) {
      const method = (form.getAttribute("method") || "").toLowerCase();
      const hasPw = !!form.querySelector("input[type=password]");
      // A GET form would put the password in the address bar, where any agent reads it.
      if (method === "get" && hasPw) return { refused: "get_form" };
      // No method means GET if the page's own script does not take over the submit. Make it POST.
      if (!method && hasPw) form.setAttribute("method", "post");
      let action;
      try { action = new URL(form.getAttribute("action") || location.href, location.href); } catch { return { refused: "bad_action" }; }
      const local = /^(localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/.test(action.hostname);
      if (action.protocol !== "https:" && !(action.protocol === "http:" && local)) return { refused: "insecure_action" };
      const btn = [...form.querySelectorAll("button, input[type=submit], input[type=image]")].find((b) => visible(b) && (b.type === "submit" || b.type === "image" || !b.getAttribute("type")));
      try { form.requestSubmit(btn || undefined); } catch { form.requestSubmit(); }
      return { submitted: true, how: btn ? "form button" : "form" };
    }
    const all = [...document.querySelectorAll("button, input[type=submit], input[type=button], [role=button]")].filter(visible);
    const after = all.filter((b) => field.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const btn = after.find((b) => words.test(b.innerText || b.value || b.getAttribute("aria-label") || "")) ||
      all.find((b) => words.test(b.innerText || b.value || b.getAttribute("aria-label") || ""));
    if (!btn) return { submitted: false, refused: "no_submit_button" };
    btn.click();
    return { submitted: true, how: "button" };
  };

  if (op === "fill") {
    // The service worker checked the tab's address a moment ago; the tab may have moved since. Write
    // nothing unless this document is still on exactly that origin.
    if (typeof a.origin !== "string" || location.origin !== a.origin) return { refused: "site_moved" };
    let all = inputs();
    let pws = all.filter((el) => el.type === "password" && !isTotp(el));
    if (pws.length > 1 && pws.every((el) => el.form)) {
      // A sign-in form beside a sign-up form (Hacker News, many forums). Use the one form that holds a
      // single password box and whose own buttons say sign in or log in and never sign up or create.
      // Anything less clear-cut is refused below, as before.
      const signIn = /sign ?in|log ?in/i;
      const signUp = /sign ?up|create|register|join|new account/i;
      const label = (b) => (b.innerText || b.value || b.getAttribute("aria-label") || "").trim();
      const forms = [...new Set(pws.map((el) => el.form))].filter((f) => {
        const own = pws.filter((el) => el.form === f);
        if (own.length !== 1 || (own[0].getAttribute("autocomplete") || "") === "new-password") return false;
        const words = [...f.querySelectorAll("button, input[type=submit], input[type=image]")].filter(visible).map(label);
        return words.some((t) => signIn.test(t)) && !words.some((t) => signUp.test(t));
      });
      if (forms.length === 1) {
        all = all.filter((el) => el.form === forms[0]);
        pws = all.filter((el) => el.type === "password" && !isTotp(el));
      }
    }
    if (pws.length > 1 && new Set(pws.map((el) => el.form)).size > 1 && !pws.some((el) => (el.getAttribute("autocomplete") || "") === "new-password")) {
      return { refused: "ambiguous_form", detail: "this page has more than one sign-in form" };
    }
    if (pws.length > 1 || pws.some((el) => (el.getAttribute("autocomplete") || "") === "new-password")) {
      return { refused: "signup_form", detail: "this looks like a sign-up or change-password form" };
    }
    const pw = pws[0] || null;
    const totp = all.find((el) => el !== pw && isTotp(el) && !isUser(el)) || null;
    const beforePw = (el) => !pw || (el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
    const textLike = (el) => ["text", "email", "tel", ""].includes(el.type) && !isTotp(el) && !/search/.test(label(el));
    // A classic sign-in form whose username box has no telling name (Hacker News calls it "acct"):
    // the one text box before the password box, in the same form. More than one, and none is used.
    const lone = pw && pw.form ? all.filter((el) => el.form === pw.form && textLike(el) && beforePw(el)) : [];
    const user = all.find((el) => isUser(el) && beforePw(el)) || (lone.length === 1 ? lone[0] : null);
    const filled = { user: false, pass: false, totp: false };
    const els = [];
    let target = null;
    if (pw && a.need.pass && a.p) {
      if (user && a.u && user.value !== a.u) { setValue(user, a.u); filled.user = true; els.push(user); }
      setValue(pw, a.p); filled.pass = true; els.push(pw); target = pw;
    } else if (totp && a.need.totp && a.t) {
      setValue(totp, a.t); filled.totp = true; els.push(totp); target = totp;
    } else if (user && !pw && a.need.user && a.u) {
      setValue(user, a.u); filled.user = true; els.push(user); target = user;
    }
    if (!target) return { nothing: true, hasPass: !!pw, hasTotp: !!totp, hasUser: !!user };
    S.filled = els;
    S.mark = a.mark;
    const leak = findExposure([a.p, a.t], els);
    if (leak.length) { scrub([a.p, a.t]); clearFilled(); return { exposed: leak }; }
    const sub = submitFor(target);
    if (sub.refused) { clearFilled(); return { refused: sub.refused, filled }; }
    return { filled, submitted: true, how: sub.how };
  }

  if (op === "probe") {
    const all = inputs();
    const pw = all.find((el) => el.type === "password" && !isTotp(el));
    return {
      sameDoc: S.mark === a.mark,
      holding: S.mark === a.mark && S.filled.some((el) => el.isConnected && el.value),
      hasPass: !!pw, passEmpty: !!pw && !pw.value,
      hasTotp: all.some((el) => isTotp(el) && !isUser(el)),
      hasUser: all.some(isUser),
      ready: document.readyState,
    };
  }

  if (op === "check") return { exposed: findExposure([a.p, a.t], S.mark === a.mark ? S.filled : []) };
  if (op === "scrub") { scrub([a.p, a.t]); return { scrubbed: true, cleared: clearFilled() }; }
  if (op === "clear") return { cleared: clearFilled() };
  return { error: "unknown op" };
}
