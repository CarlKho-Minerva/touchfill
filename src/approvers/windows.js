// Windows approval: Windows Hello (fingerprint, face or Windows Hello PIN) through Windows PowerShell
// 5.1, which can call the Windows Runtime API UserConsentVerifier.

import { fileURLToPath } from "node:url";
import { run } from "../adapters/exec.js";
import { parseAnswer } from "./answer.js";

const SCRIPT = fileURLToPath(new URL("./windows/approve.ps1", import.meta.url));

export function windowsApprover() {
  const call = async (req, timeoutMs) => {
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT], {
      input: JSON.stringify(req), timeoutMs,
    });
    if (r.timedOut) return { decision: "timeout", itemIds: [], detail: "no answer in time" };
    return parseAnswer(r.stdout, r.stderr.trim().slice(0, 160));
  };
  return {
    name: "windows-hello",
    async ask(req) {
      const { kind, agent, site, reason, candidates, code } = req;
      return call({ kind, agent, site, reason, candidates, code }, req.timeoutMs || 120_000);
    },
    async probe() {
      const a = await call({ kind: "probe" }, 30_000);
      return { available: a.decision === "available", detail: a.detail };
    },
  };
}
