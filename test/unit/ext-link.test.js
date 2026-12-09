// The broker asks the person about a browser's key once. A key whose pairing was declined or went
// unanswered gets "pair-denied" without a new prompt for as long as the broker runs, so an extension
// that keeps reconnecting (a copy in a second browser profile, or an older extension) can't put a new
// prompt in front of the person every couple of minutes. A new key is asked about as usual.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import WebSocket from "ws";
import { ExtLink } from "../../src/ext-link.js";
import { AuditLog } from "../../src/audit.js";
import { generateKeyPair, exportPublic } from "../../extension/lib/seal.js";
import { FakeApprover } from "../helpers/fake-approver.js";
import { tempHome, rmrf } from "../helpers/util.js";

// Connect as an extension with this public key and collect what the broker sends until it closes.
function visit(port, pub, ms = 8000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
    const got = [];
    const timer = setTimeout(() => { ws.terminate(); resolve({ got, closed: false }); }, ms);
    ws.on("open", () => ws.send(JSON.stringify({ t: "hello", v: 1, pub })));
    ws.on("message", (d) => got.push(JSON.parse(String(d)).t));
    ws.on("close", (code) => { clearTimeout(timer); resolve({ got, closed: true, code }); });
    ws.on("error", reject);
  });
}
const newPub = async () => exportPublic((await generateKeyPair()).publicKey);

test("a key turned down once is not asked about again; a new key is", async () => {
  const home = tempHome("tf-link-");
  const answers = [{ decision: "deny" }, { decision: "timeout" }, { decision: "approve" }];
  const approver = new FakeApprover({ pair: () => answers.shift() });
  const link = new ExtLink({ home, port: 0, approver, audit: new AuditLog(join(home, "audit.jsonl")) });
  await link.start();
  link.deniedCloseMs = 50; // test only: close refused sockets at once
  try {
    const prompts = () => approver.seen.filter((r) => r.kind === "pair").length;
    const declined = await newPub();
    let v = await visit(link.port, declined);
    assert.deepEqual(v.got, ["pairing", "pair-denied"]);
    assert.equal(prompts(), 1);

    // The same key comes back, again and again, as a reconnecting extension does: no new prompt,
    // even with the 30-second gap between prompts already over.
    for (let i = 0; i < 3; i++) {
      link.lastPairAt = 0; // test only: the gap is not what stops it
      v = await visit(link.port, declined);
      assert.deepEqual(v.got, ["pair-denied"], `visit ${i + 2}`);
      assert.equal(v.closed, true);
    }
    assert.equal(prompts(), 1, "the person was asked once");

    // A prompt nobody answers counts the same as a no.
    link.lastPairAt = 0; // test only: skip the 30-second gap between prompts
    const unanswered = await newPub();
    assert.deepEqual((await visit(link.port, unanswered)).got, ["pairing", "pair-denied"]);
    link.lastPairAt = 0;
    assert.deepEqual((await visit(link.port, unanswered)).got, ["pair-denied"]);
    assert.equal(prompts(), 2);

    // A new key (the extension's Pair again) is asked about, and pairs.
    link.lastPairAt = 0;
    const fresh = await newPub();
    v = await visit(link.port, fresh, 1500);
    assert.deepEqual(v.got, ["pairing", "paired"]);
    assert.equal(prompts(), 3);
    assert.ok(link.isPaired(fresh) && !link.isPaired(declined) && !link.isPaired(unanswered));
    assert.deepEqual(link.describe().waitingToPair, 0);
  } finally {
    await link.close();
    rmrf(home);
  }
});
