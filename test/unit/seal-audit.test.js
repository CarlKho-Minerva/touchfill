import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import {
  generateKeyPair, exportPublic, sealForExtension, openFromBroker, sealReply, openReply, pairingCode, b64, unb64,
} from "../../extension/lib/seal.js";
import { AuditLog } from "../../src/audit.js";
import { tempHome, rmrf, canary } from "../helpers/util.js";

async function pair() {
  const broker = await generateKeyPair();
  const ext = await generateKeyPair();
  return { broker, ext, brokerPub: await exportPublic(broker.publicKey), extPub: await exportPublic(ext.publicKey) };
}

test("a sealed command opens only for the paired extension, and its reply opens only for the broker", async () => {
  const k = await pair();
  const secret = canary();
  const { envelope, key } = await sealForExtension({ brokerPrivate: k.broker.privateKey, extPubB64: k.extPub, message: { id: "1", password: secret } });
  assert.ok(!JSON.stringify(envelope).includes(secret));
  const opened = await openFromBroker({ extPrivate: k.ext.privateKey, extPubB64: k.extPub, brokerPubB64: k.brokerPub, envelope });
  assert.equal(opened.message.password, secret);
  const reply = await sealReply(opened.key, { id: "1", ok: true });
  assert.deepEqual(await openReply(key, reply), { id: "1", ok: true });
});

test("another extension key cannot open it; a forged broker cannot write one", async () => {
  const k = await pair();
  const other = await generateKeyPair();
  const { envelope } = await sealForExtension({ brokerPrivate: k.broker.privateKey, extPubB64: k.extPub, message: { id: "1" } });
  await assert.rejects(openFromBroker({ extPrivate: other.privateKey, extPubB64: k.extPub, brokerPubB64: k.brokerPub, envelope }));
  // A rogue program knows the extension's public key but not the broker's private key.
  const rogue = await generateKeyPair();
  const forged = await sealForExtension({ brokerPrivate: rogue.privateKey, extPubB64: k.extPub, message: { id: "x" } });
  await assert.rejects(openFromBroker({ extPrivate: k.ext.privateKey, extPubB64: k.extPub, brokerPubB64: k.brokerPub, envelope: forged.envelope }));
});

test("any flipped bit is caught", async () => {
  const k = await pair();
  const { envelope } = await sealForExtension({ brokerPrivate: k.broker.privateKey, extPubB64: k.extPub, message: { id: "1", a: "b" } });
  const ct = unb64(envelope.ct);
  ct[3] ^= 1;
  await assert.rejects(openFromBroker({ extPrivate: k.ext.privateKey, extPubB64: k.extPub, brokerPubB64: k.brokerPub, envelope: { ...envelope, ct: b64(ct) } }));
  await assert.rejects(openFromBroker({ extPrivate: k.ext.privateKey, extPubB64: k.extPub, brokerPubB64: k.brokerPub, envelope: { eph: "AAAA", iv: envelope.iv, ct: envelope.ct } }));
});

test("the pairing code is the same on both sides and changes when a key is swapped", async () => {
  const k = await pair();
  const swapped = await exportPublic((await generateKeyPair()).publicKey);
  const a = await pairingCode(k.brokerPub, k.extPub);
  assert.match(a, /^\d{3} \d{3}$/);
  assert.equal(a, await pairingCode(k.brokerPub, k.extPub));
  assert.notEqual(a, await pairingCode(swapped, k.extPub));
  assert.notEqual(a, await pairingCode(k.brokerPub, swapped));
});

test("the audit log chains its lines and notices an edit or a removed line", () => {
  const home = tempHome();
  try {
    const path = join(home, "audit.jsonl");
    const log = new AuditLog(path);
    for (let i = 0; i < 5; i++) log.append({ event: "request", site: `s${i}.com` });
    assert.deepEqual(AuditLog.verify(path), { ok: true, entries: 5 });
    const again = new AuditLog(path); // picks up the chain after a restart
    again.append({ event: "request", site: "after-restart.com" });
    assert.equal(AuditLog.verify(path).ok, true);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    writeFileSync(path, lines.map((l, i) => (i === 2 ? l.replace("s2.com", "evil.com") : l)).join("\n") + "\n");
    assert.equal(AuditLog.verify(path).ok, false);
    writeFileSync(path, lines.filter((_, i) => i !== 1).join("\n") + "\n");
    assert.match(AuditLog.verify(path).why, /removed/);
  } finally {
    rmrf(home);
  }
});

test("the audit log refuses a field that could hold a secret", () => {
  const home = tempHome();
  try {
    const log = new AuditLog(join(home, "audit.jsonl"));
    assert.throws(() => log.append({ event: "x", password: "hunter2" }), /refusing/);
    assert.throws(() => log.append({ event: "x", nested: { totp: "123456" } }), /refusing/);
    log.append({ event: "x", hasTotp: true });
  } finally {
    rmrf(home);
  }
});
