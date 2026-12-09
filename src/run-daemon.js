// Start the broker the way the shipped programs do: approval by the operating system's own prompt,
// with no option that could change that.

import { startDaemon } from "./daemon.js";
import { platformApprover } from "./approvers/index.js";
import { ensureHome, loadConfig } from "./config.js";

export async function runDaemon() {
  // Print only the message of an unexpected error, never the error object, which could hold values.
  process.on("uncaughtException", (e) => { console.error(`touchfill broker stopped: ${e && e.message}`); process.exit(1); });
  process.on("unhandledRejection", (e) => { console.error(`touchfill broker error: ${e && e.message}`); });
  const home = ensureHome();
  const config = loadConfig(home);
  const d = await startDaemon({ approver: platformApprover(config), home, config, log: (m) => console.error(m) });
  const stop = async () => { await d.close(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return d;
}
