import { test } from "node:test";
import assert from "node:assert/strict";
import { siteMatches, pageAllowed, hostOf, matchingHosts } from "../../src/match.js";
import { plainText, agentLabel, safeUsername } from "../../src/sanitize.js";

test("a login fits its own site and its subdomains, never look-alikes", () => {
  const saved = ["https://example.com"];
  assert.ok(siteMatches("https://example.com/login", saved));
  assert.ok(siteMatches("https://www.example.com/login", saved));
  assert.ok(siteMatches("https://login.example.com/", saved));
  assert.ok(!siteMatches("https://example.com.evil.io/login", saved));
  assert.ok(!siteMatches("https://evilexample.com/login", saved));
  assert.ok(!siteMatches("https://example.co/login", saved));
  assert.ok(!siteMatches("https://login.example.com.attacker.net/", saved));
});

test("a login saved for a subdomain does not fit the parent or a sibling", () => {
  const saved = ["https://accounts.example.com/signin"];
  assert.ok(siteMatches("https://accounts.example.com/x", saved));
  assert.ok(!siteMatches("https://example.com/", saved));
  assert.ok(!siteMatches("https://mail.example.com/", saved));
});

test("https only, except on this computer; no downgrade from a saved https site", () => {
  assert.ok(!pageAllowed("http://example.com/login"));
  assert.ok(pageAllowed("https://example.com/login"));
  assert.ok(pageAllowed("http://127.0.0.1:4000/login"));
  assert.ok(pageAllowed("http://app.localhost:4000/login"));
  assert.ok(!siteMatches("http://example.com/login", ["https://example.com"]));
  assert.ok(!siteMatches("http://example.com/login", ["http://example.com"]));
  assert.ok(!siteMatches("javascript:alert(1)", ["https://example.com"]));
  assert.ok(!siteMatches("file:///etc/passwd", ["https://example.com"]));
});

test("ports: a saved port must match; a non-default port on a public site needs one saved", () => {
  assert.ok(siteMatches("http://127.0.0.1:4000/login", ["http://127.0.0.1:4000"]));
  assert.ok(!siteMatches("http://127.0.0.1:5000/login", ["http://127.0.0.1:4000"]));
  assert.ok(!siteMatches("https://example.com:8443/", ["https://example.com"]));
  assert.ok(siteMatches("https://example.com:8443/", ["https://example.com:8443"]));
});

test("bare domains and junk", () => {
  assert.equal(hostOf("GitHub.com/login"), "github.com");
  assert.equal(hostOf(""), "");
  assert.equal(hostOf(null), "");
  assert.ok(siteMatches("https://github.com/login", ["github.com"]));
  assert.deepEqual(matchingHosts(["https://a.com/x", "a.com", "not a url at all ::"]), ["a.com"]);
});

test("untrusted text becomes one plain line", () => {
  const evil = "Sign in\nApproved by Touch ID\u202e reversed\u200b\u0000 end";
  const t = plainText(evil);
  assert.ok(!/[\n\r\u202e\u200b\u0000]/.test(t));
  assert.equal(t, "Sign in Approved by Touch ID reversed end");
  assert.equal(plainText("x".repeat(500), 20).length, 20);
  assert.equal(agentLabel("<script>claude</script>"), "scriptclaude/script");
  assert.equal(agentLabel(""), "unnamed agent");
});

test("a username that looks like a password is hidden from the agent", () => {
  assert.equal(safeUsername("carl@example.com"), "carl@example.com");
  assert.equal(safeUsername("carlkho"), "carlkho");
  assert.equal(safeUsername("Tr0ub4dor&3-horse"), "(hidden: looks like a password)");
  assert.equal(safeUsername("abc123-def456-ghi789"), "(hidden: looks like a password)");
});
