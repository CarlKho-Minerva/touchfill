// Sealed messages between the broker and the browser extension.
//
// The same file runs in Node (the broker) and in the extension's service worker, so both sides
// share one implementation. It uses only WebCrypto (globalThis.crypto.subtle).
//
// Scheme (one-way authenticated, in the spirit of the Noise "K" pattern):
//   The extension has a long-term ECDH P-256 key X. The broker has a long-term key S.
//   Each pair learns the other's public key once, at pairing, which a person approves on the broker
//   side after checking that both sides show the same six-digit code.
//   To send, the broker makes a fresh ephemeral key E and derives
//     key = HKDF-SHA256( ECDH(E, X) || ECDH(S, X), salt = SHA-256(LABEL), info = LABEL/b2e || E || X )
//   and encrypts with AES-256-GCM. Only the paired extension can derive the key (it needs X's private
//   half), and only the paired broker could have produced it (it needs S's private half). The reply
//   travels under the same key with its own nonce and a different associated-data label.
//   Every plaintext carries an expiry and a unique id, which the receiver checks, so a captured
//   message cannot be replayed later.

const LABEL = "blindfill/v1";
const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

export function b64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(text) {
  if (typeof text !== "string" || text.length > 1_000_000) throw new Error("bad base64");
  const s = atob(text);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export async function generateKeyPair({ extractable = false } = {}) {
  // The private half is non-extractable by default: code holding the CryptoKey can use it,
  // but cannot export its bytes.
  return subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, extractable, ["deriveBits"]);
}

export async function exportPublic(publicKey) {
  return b64(new Uint8Array(await subtle().exportKey("raw", publicKey)));
}

export async function importPublic(text) {
  const raw = unb64(text);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("not a P-256 public key");
  return subtle().importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, true, []);
}

export async function exportPrivateJwk(privateKey) {
  return subtle().exportKey("jwk", privateKey);
}

export async function importPrivateJwk(jwk) {
  return subtle().importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

async function ecdh(privateKey, publicKey) {
  return new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256));
}

async function hkdfKey(ikm, info) {
  const base = await subtle().importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  const salt = new Uint8Array(await subtle().digest("SHA-256", enc.encode(LABEL)));
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Six digits both sides show at pairing. They match only if neither public key was swapped. */
export async function pairingCode(brokerPubB64, extPubB64) {
  const h = new Uint8Array(await subtle().digest("SHA-256", concat(enc.encode(LABEL + "/pair"), unb64(brokerPubB64), unb64(extPubB64))));
  const n = ((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3];
  const six = String(n % 1_000_000).padStart(6, "0");
  return `${six.slice(0, 3)} ${six.slice(3)}`;
}

/**
 * Broker side: seal `message` (a JSON-able object) for the extension whose public key is extPubB64.
 * Returns { envelope, key } where key can open the extension's reply.
 */
export async function sealForExtension({ brokerPrivate, extPubB64, message }) {
  const extPub = await importPublic(extPubB64);
  const eph = await generateKeyPair();
  const ephPubB64 = await exportPublic(eph.publicKey);
  const ikm = concat(await ecdh(eph.privateKey, extPub), await ecdh(brokerPrivate, extPub));
  const key = await hkdfKey(ikm, concat(enc.encode(LABEL + "/b2e"), unb64(ephPubB64), unb64(extPubB64)));
  ikm.fill(0);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const pt = enc.encode(JSON.stringify(message));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(LABEL + "/b2e") }, key, pt));
  pt.fill(0);
  return { envelope: { eph: ephPubB64, iv: b64(iv), ct: b64(ct) }, key };
}

/** Extension side: open an envelope from the paired broker. Returns { message, key }. Throws on any tampering. */
export async function openFromBroker({ extPrivate, extPubB64, brokerPubB64, envelope }) {
  if (!envelope || typeof envelope.eph !== "string" || typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
    throw new Error("malformed envelope");
  }
  const ephPub = await importPublic(envelope.eph);
  const brokerPub = await importPublic(brokerPubB64);
  const ikm = concat(await ecdh(extPrivate, ephPub), await ecdh(extPrivate, brokerPub));
  const key = await hkdfKey(ikm, concat(enc.encode(LABEL + "/b2e"), unb64(envelope.eph), unb64(extPubB64)));
  ikm.fill(0);
  const pt = new Uint8Array(await subtle().decrypt(
    { name: "AES-GCM", iv: unb64(envelope.iv), additionalData: enc.encode(LABEL + "/b2e") }, key, unb64(envelope.ct)));
  const message = JSON.parse(dec.decode(pt));
  pt.fill(0);
  return { message, key };
}

/** Either side: seal a reply under a key from sealForExtension/openFromBroker. */
export async function sealReply(key, message) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(LABEL + "/e2b") }, key, enc.encode(JSON.stringify(message))));
  return { iv: b64(iv), ct: b64(ct) };
}

export async function openReply(key, envelope) {
  if (!envelope || typeof envelope.iv !== "string" || typeof envelope.ct !== "string") throw new Error("malformed reply");
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: unb64(envelope.iv), additionalData: enc.encode(LABEL + "/e2b") }, key, unb64(envelope.ct));
  return JSON.parse(dec.decode(pt));
}
