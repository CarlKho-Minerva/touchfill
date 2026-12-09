// The touchfill extension's service worker.
//
// It keeps one WebSocket to the broker on 127.0.0.1, pairs with it once (the person approves on the
// broker side and checks the six-digit code shown in this extension's settings page), and then
// carries out sealed commands: find a tab, hide password-manager pop-ups in a tab an agent drives,
// and fill a login.
//
// A fill is the only time a secret exists here. It arrives sealed, is opened in memory, written into
// the page, submitted, checked, and dropped. Nothing is written to storage, logged or sent anywhere
// except into the page whose address matches the login's saved websites.

import { generateKeyPair, exportPublic, openFromBroker, sealReply, pairingCode } from "./lib/seal.js";
import { siteMatches, hostOf } from "./lib/match.js";
import { pageOp } from "./page-ops.js";

const DEFAULT_PORT = 47017;
let ws = null;
let reconnectTimer = null;
const seen = new Map();

// ------------------------------------------------------------------ the extension's own key (IndexedDB)

function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("touchfill", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction("keys", mode);
    const r = fn(tx.objectStore("keys"));
    tx.oncomplete = () => resolve(r && r.result);
    tx.onerror = () => reject(tx.error);
  });
}
// One key per extension, made once. On 2026-12-08 in Dia, the two startup paths below (the top-level
// connect() and onInstalled) asked for the key at the same moment on a fresh install. Each found none
// and made its own, so the socket paired with one key while commands were opened with the other and
// the extension never answered. Every caller now shares the same promise.
// (test/e2e/startup-race.test.js)
let keyPromise = null;
function getKey() {
  if (!keyPromise) keyPromise = loadOrMakeKey().catch((e) => { keyPromise = null; throw e; });
  return keyPromise;
}
async function loadOrMakeKey() {
  let k = await idb("readonly", (s) => s.get("ext"));
  if (!k) {
    const kp = await generateKeyPair(); // private half is non-extractable
    k = { privateKey: kp.privateKey, pub: await exportPublic(kp.publicKey) };
    await idb("readwrite", (s) => s.put(k, "ext"));
  }
  return k;
}
async function forgetPairing() {
  keyPromise = null;
  await idb("readwrite", (s) => s.delete("ext"));
  keyPromise = null; // a getKey() that ran during the delete may have cached the old key
  await chrome.storage.local.remove(["brokerPub", "pairHold"]);
  await chrome.storage.session.remove("pendingBroker");
  await setStatus({ paired: false, code: null, held: false, note: "pairing forgotten; reconnecting" });
  if (ws) ws.close(); else connect();
}

// ------------------------------------------------------------------ status (shown on the settings page)

async function setStatus(patch) {
  const { status = {} } = await chrome.storage.session.get("status");
  const next = { ...status, ...patch, at: Date.now() };
  await chrome.storage.session.set({ status: next });
  const text = next.code ? "PAIR" : next.connected && next.paired ? "" : "OFF";
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title: next.code ? `touchfill: pairing code ${next.code}` : next.connected && next.paired ? "touchfill: ready" : next.held ? "touchfill: not paired; open its settings and press Pair again" : "touchfill: broker not connected" });
}

// ------------------------------------------------------------------ connection

// One socket at a time. connect() is called from several places (startup, onInstalled, the alarm, a
// reconnect timer); openSocket() awaits storage before it sets ws, so without this guard two callers
// could both pass the check and open two sockets (Dia, 2026-12-08).
let connecting = null;
function connect() {
  if (!connecting) connecting = openSocket().finally(() => { connecting = null; });
  return connecting;
}

async function openSocket() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(reconnectTimer);
  // A copy whose pairing was declined or went unanswered stays quiet until the person presses Pair
  // again on the settings page; reconnecting by itself would ask them again every couple of minutes.
  // (test/e2e/pairing-declined.test.js)
  if ((await chrome.storage.local.get("pairHold")).pairHold) return;
  const { port = DEFAULT_PORT } = await chrome.storage.local.get("port");
  const key = await getKey();
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${Number(port) || DEFAULT_PORT}`);
  } catch {
    reconnectTimer = setTimeout(connect, 3000);
    return;
  }
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ t: "hello", v: 1, pub: key.pub }));
  // Control messages (welcome, pairing, paired, ...) run one at a time in the order they arrived, and
  // each command waits for the control messages that came before it, so pairing state is saved before
  // any command reads it. Commands themselves still run side by side. (test/e2e/pairing.test.js)
  let control = Promise.resolve();
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.t === "cmd") { control.then(() => onMessage(sock, msg)).catch(() => {}); return; }
    control = control.then(() => onMessage(sock, msg)).catch(() => {});
  };
  sock.onclose = () => {
    if (ws === sock) ws = null;
    setStatus({ connected: false });
    reconnectTimer = setTimeout(connect, 2000);
  };
  sock.onerror = () => {};
}

setInterval(() => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ping" })); }, 20_000);
chrome.alarms.create("touchfill-wake", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());

async function onMessage(sock, msg) {
  const { brokerPub } = await chrome.storage.local.get("brokerPub");
  if (msg.t === "welcome") {
    if (!brokerPub) { await forgetPairing(); return; } // the broker knows us but we lost its key: pair again
    if (brokerPub !== msg.broker) {
      await setStatus({ connected: false, paired: false, note: "a different broker answered on this port; open touchfill's settings and press Forget pairing to pair with it" });
      sock.close();
      return;
    }
    await setStatus({ connected: true, paired: true, code: null, note: "" });
    return;
  }
  if (msg.t === "pairing") {
    if (brokerPub && brokerPub !== msg.broker) {
      await setStatus({ connected: false, paired: false, code: null, note: "a different broker wants to pair; press Forget pairing first if you expected this" });
      sock.close();
      return;
    }
    const key = await getKey();
    const code = await pairingCode(msg.broker, key.pub); // computed here, never taken from the broker
    await chrome.storage.session.set({ pendingBroker: msg.broker });
    await setStatus({ connected: true, paired: false, code, note: "approve the pairing on your computer and check the code matches" });
    return;
  }
  if (msg.t === "paired") {
    const { pendingBroker } = await chrome.storage.session.get("pendingBroker");
    if (!pendingBroker || pendingBroker !== msg.broker) return;
    if (!brokerPub) await chrome.storage.local.set({ brokerPub: pendingBroker });
    await chrome.storage.session.remove("pendingBroker");
    await setStatus({ connected: true, paired: true, code: null, note: "" });
    return;
  }
  if (msg.t === "pair-denied") {
    await chrome.storage.local.set({ pairHold: true });
    await setStatus({ connected: false, paired: false, code: null, held: true, note: "the pairing was declined or nobody answered it, so touchfill stopped asking" });
    sock.close();
    return;
  }
  if (msg.t === "pair-wait") { await setStatus({ note: String(msg.detail || "").slice(0, 120) }); return; }
  if (msg.t === "cmd") await onCommand(sock, msg, brokerPub);
}

async function onCommand(sock, msg, brokerPub) {
  if (!brokerPub || typeof msg.id !== "string") return;
  const key = await getKey();
  let opened;
  try {
    opened = await openFromBroker({ extPrivate: key.privateKey, extPubB64: key.pub, brokerPubB64: brokerPub, envelope: msg.env });
  } catch {
    return; // not from our broker: ignore
  }
  const m = opened.message;
  const now = Date.now();
  for (const [id, exp] of seen) if (exp < now) seen.delete(id);
  if (m.id !== msg.id || typeof m.exp !== "number" || m.exp < now || seen.has(m.id)) return;
  seen.set(m.id, m.exp);
  let out;
  try {
    out = await dispatch(m);
  } catch (e) {
    out = { ok: false, outcome: "error", detail: String(e && e.message || e).slice(0, 160) };
  } finally {
    for (const k of Object.keys(m)) m[k] = null; // drop the opened command, secrets included
  }
  const env = await sealReply(opened.key, { ...out, id: msg.id });
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ t: "reply", id: msg.id, env }));
}

async function dispatch(m) {
  if (m.type === "tab.resolve") return resolveTab(m.url);
  if (m.type === "agentic.on") { await agenticOn(m.tabId, m.sessionId); return { ok: true }; }
  if (m.type === "agentic.off") { await agenticOff(m.sessionId); return { ok: true }; }
  if (m.type === "fill") return doFill(m);
  return { ok: false, outcome: "error", detail: "unknown command" };
}

// ------------------------------------------------------------------ tabs

async function resolveTab(url) {
  let want;
  try { want = new URL(url); } catch { return { found: false }; }
  const tabs = await chrome.tabs.query({});
  const parse = (u) => { try { return new URL(u); } catch { return null; } };
  const sets = [
    tabs.filter((t) => t.url === url),
    tabs.filter((t) => { const x = parse(t.url); return x && x.origin === want.origin && x.pathname === want.pathname; }),
    tabs.filter((t) => { const x = parse(t.url); return x && x.origin === want.origin; }),
  ];
  for (const set of sets) {
    if (set.length === 1) return { found: true, tabId: set[0].id, url: set[0].url };
    if (set.length > 1) {
      const active = set.filter((t) => t.active);
      if (active.length === 1) return { found: true, tabId: active[0].id, url: active[0].url };
      return { found: false, ambiguous: set.length };
    }
  }
  return { found: false };
}

// ------------------------------------------------------------------ Agentic Mode: hide password-manager pop-ups in agent tabs

// Inline menus, save prompts and notification frames that password managers draw into pages. An agent
// driving the tab could otherwise click through them to logins nobody approved. Best effort: a manager
// that renames its elements, or draws inside a closed shadow root, is not covered.
const HIDE_CSS = [
  "protonpass-root", "protonpass-control", "[data-protonpass-role]",
  "com-1password-button", "com-1password-menu", "com-1password-notification", "com-1password-inline-menu",
  "[data-lastpass-root]", "[data-lastpass-icon-root]", "div[id^=\"__lpform_\"]",
  "[data-dashlanecreated]", "#bit-notification-bar-iframe",
  "iframe[src^=\"chrome-extension://\"]", "iframe[src^=\"moz-extension://\"]",
].join(", ") + " { display: none !important; visibility: hidden !important; pointer-events: none !important; }";

async function agenticTabs() {
  const { agentic = {} } = await chrome.storage.session.get("agentic");
  return agentic;
}
async function hideIn(tabId) {
  try { await chrome.scripting.insertCSS({ target: { tabId }, css: HIDE_CSS, origin: "USER" }); } catch { /* page not scriptable */ }
  try { await chrome.action.setBadgeText({ tabId, text: "AGT" }); } catch { /* tab gone */ }
}
async function agenticOn(tabId, sessionId) {
  const agentic = await agenticTabs();
  const list = new Set(agentic[tabId] || []);
  list.add(String(sessionId));
  agentic[tabId] = [...list];
  await chrome.storage.session.set({ agentic });
  await hideIn(tabId);
}
async function agenticOff(sessionId) {
  const agentic = await agenticTabs();
  for (const [tabId, list] of Object.entries(agentic)) {
    const rest = list.filter((s) => s !== String(sessionId));
    if (rest.length) { agentic[tabId] = rest; continue; }
    delete agentic[tabId];
    const id = Number(tabId);
    try { await chrome.scripting.removeCSS({ target: { tabId: id }, css: HIDE_CSS, origin: "USER" }); } catch { /* ignore */ }
    try { await chrome.action.setBadgeText({ tabId: id, text: "" }); } catch { /* ignore */ }
  }
  await chrome.storage.session.set({ agentic });
}
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== "loading" && info.status !== "complete") return;
  const agentic = await agenticTabs();
  if (agentic[tabId]) await hideIn(tabId);
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const agentic = await agenticTabs();
  if (agentic[tabId]) { delete agentic[tabId]; await chrome.storage.session.set({ agentic }); }
});

// ------------------------------------------------------------------ the fill

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(tabId, op, args) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "ISOLATED", func: pageOp, args: [op, args] });
  return res && res.result;
}

async function tabUrl(tabId) {
  try { return (await chrome.tabs.get(tabId)).url || ""; } catch { return ""; }
}

async function waitReady(tabId) {
  for (let i = 0; i < 40; i++) {
    try {
      const p = await run(tabId, "probe", { mark: "" });
      if (p && p.ready !== "loading") return true;
    } catch { /* navigating */ }
    await sleep(125);
  }
  return false;
}

// After a submit: wait until the values have left the page (a new page loaded, or the page's own
// script took them), or report that the form is stuck holding them.
async function settle(tabId, mark, kind) {
  const t0 = Date.now();
  while (Date.now() - t0 < 10_000) {
    await sleep(200);
    let p;
    try { p = await run(tabId, "probe", { mark }); } catch { continue; }
    if (!p) continue;
    if (!p.sameDoc) { if (p.ready === "loading") continue; return { moved: true }; }
    if (kind === "user") { if (p.hasPass || p.hasTotp || !p.hasUser) return { moved: true }; continue; }
    if (!p.holding) return { moved: true };
  }
  try {
    const p = await run(tabId, "probe", { mark });
    if (p && p.sameDoc && (kind === "user" || p.holding)) return { stuck: true };
  } catch { /* navigating away is not stuck */ }
  return { moved: true };
}

const REFUSALS = {
  signup_form: "this looks like a sign-up or change-password form, so nothing was filled",
  ambiguous_form: "this page has more than one sign-in form and touchfill could not tell which is meant, so nothing was filled",
  get_form: "the form would put the password in the address bar, so nothing was submitted",
  insecure_action: "the form would send the password over plain http, so nothing was submitted",
  site_moved: "the tab moved to another address just before the fill, so nothing was filled",
  bad_action: "the form's target address could not be read, so nothing was submitted",
  no_submit_button: "no sign-in button was found; the filled values were cleared",
};

async function doFill(m) {
  const tabId = Number(m.tabId);
  const hosts = Array.isArray(m.hosts) ? m.hosts : [];
  let creds = { u: String(m.username || ""), p: String(m.password || ""), t: String(m.totp || "") };
  const need = { user: !!creds.u, pass: !!creds.p, totp: !!creds.t };
  let steps = 0;
  const done = async (ok, outcome, detail) => ({ ok, outcome, detail, steps, url: await tabUrl(tabId) });
  // The tab's address if it is on one of the login's saved sites, otherwise null.
  const onSite = async () => { const u = await tabUrl(tabId); return siteMatches(u, hosts) ? u : null; };
  try {
    if (!(await onSite())) return done(false, "site_mismatch", "the tab is not on a website saved with this login");
    await agenticOn(tabId, m.sessionId);
    for (let round = 0; round < 4; round++) {
      if (!(await onSite())) {
        return steps ? done(true, "signed_in", `the site moved on to ${hostOf(await tabUrl(tabId))}`) : done(false, "site_mismatch", "the tab left the login's site");
      }
      await waitReady(tabId);
      const here = await onSite();
      if (!here) return done(false, "site_mismatch", "the tab left the login's site");
      const mark = crypto.randomUUID();
      let r;
      try { r = await run(tabId, "fill", { u: creds.u, p: creds.p, t: creds.t, need, mark, origin: new URL(here).origin }); } catch (e) {
        return done(false, "error", "could not reach the page");
      }
      if (!r) return done(false, "error", "the page did not answer");
      if (r.exposed) return done(false, "secret_visible", `the page showed the secret (${r.exposed.join(", ")}); touchfill removed it and cleared the fields`);
      if (r.refused) return done(false, r.refused, REFUSALS[r.refused] || r.detail || "refused");
      if (r.nothing) {
        if (!steps) return done(false, "no_login_form", "no login field was found on the page");
        if (r.hasPass && !need.pass) return done(false, "rejected", "the sign-in form came back after the password went in; the site probably refused it");
        if (r.hasTotp && !creds.t) return done(false, "needs_code", "the site asks for a one-time code that this login does not hold");
        break;
      }
      steps++;
      if (r.filled.user) need.user = false;
      if (r.filled.pass) { need.pass = false; need.user = false; }
      if (r.filled.totp) need.totp = false;
      const kind = r.filled.pass ? "pass" : r.filled.totp ? "totp" : "user";
      const s = await settle(tabId, mark, kind);
      if (s.stuck) {
        try { await run(tabId, "clear", {}); } catch { /* ignore */ }
        return done(false, "not_submitted", "the form did not submit; touchfill cleared the filled values");
      }
      if (await onSite()) {
        let c = null;
        try { c = await run(tabId, "check", { p: creds.p, t: creds.t, mark }); } catch { /* navigating */ }
        if (c && c.exposed && c.exposed.length) {
          try { await run(tabId, "scrub", { p: creds.p, t: creds.t }); } catch { /* ignore */ }
          return done(false, "secret_visible", `the page showed the secret after submitting (${c.exposed.join(", ")}); touchfill removed it`);
        }
      }
    }
    return done(true, "signed_in", steps > 1 ? `filled and submitted ${steps} steps` : "filled and submitted");
  } finally {
    creds.u = creds.p = creds.t = null;
    creds = null;
  }
}

// ------------------------------------------------------------------ settings page

chrome.runtime.onMessage.addListener((req, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.url || !sender.url.startsWith(chrome.runtime.getURL(""))) return false;
  (async () => {
    if (req && req.type === "status") {
      const { status = {} } = await chrome.storage.session.get("status");
      const { port = DEFAULT_PORT, pairHold = false } = await chrome.storage.local.get(["port", "pairHold"]);
      return { ...status, port, held: !!pairHold };
    }
    if (req && req.type === "set-port") {
      const port = Number(req.port);
      if (!(port > 1024 && port < 65536)) return { error: "port must be 1025 to 65535" };
      await chrome.storage.local.set({ port });
      await chrome.storage.local.remove("pairHold"); // a different broker has never been asked
      await setStatus({ held: false });
      if (ws) ws.close(); else connect();
      return { ok: true };
    }
    if (req && req.type === "forget") { await forgetPairing(); return { ok: true }; }
    return { error: "unknown" };
  })().then(reply);
  return true;
});

chrome.storage.local.get("pairHold").then(({ pairHold }) => setStatus({ connected: false, held: !!pairHold })).catch(() => {});
connect();
