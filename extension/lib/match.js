// Shared by the broker (Node) and the extension: which saved logins fit which page.
// See src/match.js for the rule in words.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  return LOOPBACK.has(h) || h.endsWith(".localhost");
}

/** Parse a URL or a bare domain ("example.com", "example.com/login") into a URL, or null. */
export function parseSite(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (!t || t.length > 2048) return null;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t);
    const u = new URL(hasScheme ? t : `https://${t}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

export function hostOf(text) {
  const u = parseSite(text);
  return u ? u.hostname.toLowerCase() : "";
}

const bare = (h) => String(h || "").toLowerCase().replace(/^www\./, "");
const defaultPort = (u) => (u.port ? u.port : u.protocol === "https:" ? "443" : "80");

/** May anything be filled into this page at all? https, or http on this computer only. */
export function pageAllowed(pageUrl) {
  const u = parseSite(pageUrl);
  if (!u) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

/** Does a login saved with `savedUrls` fit the page at `pageUrl`? */
export function siteMatches(pageUrl, savedUrls) {
  const page = parseSite(pageUrl);
  if (!page || !pageAllowed(pageUrl)) return false;
  const ph = bare(page.hostname);
  for (const s of savedUrls || []) {
    const saved = parseSite(s);
    if (!saved) continue;
    if (saved.protocol === "https:" && page.protocol !== "https:") continue;
    if (saved.protocol === "http:" && !isLoopbackHost(saved.hostname)) continue;
    // URL drops a default port, so saved.port is set only for a non-default one.
    if (saved.port && defaultPort(saved) !== defaultPort(page)) continue;
    if (!saved.port && page.port && !isLoopbackHost(page.hostname)) continue;
    const sh = bare(saved.hostname);
    if (!sh) continue;
    if (ph === sh || ph.endsWith("." + sh)) return true;
  }
  return false;
}

/** The saved hosts on a login, lowercased, for display and for the extension's own check. */
export function matchingHosts(savedUrls) {
  const out = [];
  for (const s of savedUrls || []) {
    const u = parseSite(s);
    if (u && !out.includes(u.host.toLowerCase())) out.push(u.host.toLowerCase());
  }
  return out;
}
