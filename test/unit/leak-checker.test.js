// Positive control for every leak test: the checker has to catch a secret that IS there, in each
// form it looks for. Without this, "no canary found" could mean the checker never looks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { canary, assertNoLeak } from "../helpers/util.js";

test("the leak checker catches a planted secret, plain, base64 and URL-encoded", () => {
  const s = canary("CTRL") + " /+=&?";
  for (const text of [`x ${s} y`, Buffer.from(s).toString("base64"), `q=${encodeURIComponent(s)}`]) {
    assert.throws(() => assertNoLeak(text, [s], "control"), /secret leaked into control/);
  }
  assert.doesNotThrow(() => assertNoLeak("nothing here", [s], "control"));
});
