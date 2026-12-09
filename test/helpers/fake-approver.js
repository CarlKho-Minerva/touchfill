// TEST ONLY. An approver the test decides for. It lives under test/, is never imported by src/ or
// bin/ (test/unit/no-bypass.test.js checks), and is not shipped in the npm package ("files" in
// package.json). The only way it reaches a Broker is a test constructing one by hand.

export class FakeApprover {
  constructor({ login, pair } = {}) {
    this.name = "test-approver";
    this.login = login || ((req) => ({ decision: "approve", itemIds: [req.candidates[0].id] }));
    this.pair = pair || (() => ({ decision: "approve" }));
    this.seen = [];
  }

  async ask(req) {
    this.seen.push(JSON.parse(JSON.stringify(req)));
    const fn = req.kind === "pair" ? this.pair : this.login;
    return fn(req);
  }

  async probe() {
    return { available: true, detail: "test" };
  }
}
