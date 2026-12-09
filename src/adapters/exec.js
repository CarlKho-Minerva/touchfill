// Run a password manager's command-line tool. Secrets go in through stdin (never argv, which other
// programs on the computer can read) and come out through stdout, which only the broker reads.
// Nothing here logs what it runs or what comes back.

import { spawn } from "node:child_process";

export function run(cmd, args, { input = null, env = null, unset = [], timeoutMs = 30_000, maxBytes = 8 << 20 } = {}) {
  // unset: variables the child must not inherit from this process (removed, not set to empty).
  let childEnv = env ? { ...process.env, ...env } : process.env;
  if (unset.length) { childEnv = { ...childEnv }; for (const k of unset) delete childEnv[k]; }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      resolve({ code: 127, stdout: "", stderr: String(e.message), timedOut: false });
      return;
    }
    const out = [];
    const err = [];
    let size = 0;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => { size += d.length; if (size <= maxBytes) out.push(d); else child.kill("SIGKILL"); });
    child.stderr.on("data", (d) => { if (err.length < 64) err.push(d); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, stdout: "", stderr: String(e.message), timedOut }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const text = stdout.toString("utf8");
      stdout.fill(0);
      resolve({ code: code ?? 124, stdout: text, stderr: Buffer.concat(err).toString("utf8"), timedOut });
    });
    child.stdin.on("error", () => {});
    if (input !== null) child.stdin.end(input); else child.stdin.end();
  });
}

/** One short, safe line from a tool's error output, with any of `secrets` taken out. */
export function errLine(r, secrets = []) {
  let s = (r.stderr || "").trim().split(/\r?\n/).filter(Boolean).pop() || `exit ${r.code}`;
  for (const v of secrets) if (typeof v === "string" && v.length >= 3) s = s.split(v).join("[hidden]");
  return s.slice(0, 160);
}
