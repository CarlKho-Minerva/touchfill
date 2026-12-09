// Everything an agent sends is an untrusted claim. Before any of it reaches the approval prompt it is
// turned into one short line of plain text: no control characters, no bidirectional overrides that
// could reorder what a person reads, no zero-width characters, no line breaks that could fake a
// second line of the prompt.

// C0 and C1 controls, bidi embeddings/overrides/isolates, zero-width and BOM, line/paragraph separators.
const STRIP = new RegExp("[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2064\u2066-\u2069\ufeff]", "g");

export function plainText(value, max = 160) {
  if (value === undefined || value === null) return "";
  let s = String(value).normalize("NFKC").replace(STRIP, " ").replace(/\s+/g, " ").trim();
  if (s.length > max) s = s.slice(0, Math.max(0, max - 3)).trimEnd() + "...";
  return s;
}

/** A label an agent picks for itself ("claude-code"). Letters, digits and a few separators only. */
export function agentLabel(value) {
  const s = plainText(value, 40).replace(/[^A-Za-z0-9 ._@:/-]/g, "").trim();
  return s || "unnamed agent";
}

/** An id the broker issued (grant, item, session). Rejects anything that is not a plain token. */
export function plainId(value, max = 200) {
  if (typeof value !== "string" || !value || value.length > max) return null;
  return /^[A-Za-z0-9._:/=+@ -]+$/.test(value) ? value : null;
}

// Some vault entries hold a password in the username field by mistake. Usernames go to the agent, so
// one that looks like a password is replaced. (Heuristic: no @, and either a generated-password shape
// or mixed case, digits and symbols at 12+ characters.)
export function safeUsername(value) {
  const u = plainText(value, 120);
  if (!u || u.includes("@")) return u;
  const generated = /^[a-z0-9]{6}-[a-z0-9]{6}-[a-z0-9]{6}$/i.test(u);
  const mixed = u.length >= 12 && /[a-z]/.test(u) && /[A-Z]/.test(u) && /\d/.test(u) && /[^A-Za-z0-9._ -]/.test(u);
  return generated || mixed ? "(hidden: looks like a password)" : u;
}
