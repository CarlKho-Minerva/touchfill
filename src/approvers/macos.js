// macOS approval: a small Swift program (macos/approve.swift) that shows a chooser and then the
// system's Touch ID prompt. touchfill compiles it the first time it is needed, with the swiftc that
// ships with Xcode or the Command Line Tools.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { run } from "../adapters/exec.js";
import { parseAnswer } from "./answer.js";
import { touchfillHome } from "../config.js";

const SOURCE = fileURLToPath(new URL("./macos/approve.swift", import.meta.url));

export async function ensureMacHelper(home = touchfillHome()) {
  const src = readFileSync(SOURCE);
  const tag = createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = join(home, "bin");
  const bin = join(dir, `touchfill-approve-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const r = await run("swiftc", ["-O", "-swift-version", "5", SOURCE, "-o", bin], { timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`could not build the Touch ID helper (swiftc exit ${r.code}): ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
  return bin;
}

export function macosApprover(config) {
  const policy = config?.approval?.macos || "biometrics";
  const home = config?.home;
  const call = async (req, timeoutMs) => {
    let bin;
    try { bin = await ensureMacHelper(home); } catch (e) { return { decision: "unavailable", itemIds: [], detail: e.message }; }
    const r = await run(bin, [], { input: JSON.stringify({ ...req, policy, timeoutSeconds: Math.round(timeoutMs / 1000) }), timeoutMs: timeoutMs + 10_000 });
    if (r.timedOut) return { decision: "timeout", itemIds: [], detail: "no answer in time" };
    return parseAnswer(r.stdout, r.stderr.trim().slice(0, 160));
  };
  return {
    name: `macos-${policy}`,
    async ask(req) {
      const { kind, agent, site, reason, candidates, code } = req;
      return call({ kind, agent, site, reason, candidates, code }, req.timeoutMs || 120_000);
    },
    async probe() {
      const a = await call({ kind: "probe" }, 15_000);
      return { available: a.decision === "available", detail: a.detail };
    },
  };
}
