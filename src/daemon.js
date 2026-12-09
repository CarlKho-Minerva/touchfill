// Put the broker together: audit log, extension link, agent socket.
// The caller must pass the approver. The shipped program (bin/blindfilld.js) passes the operating
// system's prompt and has no way to pass anything else.

import { join } from "node:path";
import { AuditLog } from "./audit.js";
import { Broker } from "./broker.js";
import { ExtLink } from "./ext-link.js";
import { AgentServer } from "./agent-server.js";
import { ensureHome, loadConfig, agentSocketPath } from "./config.js";
import { createAdapters } from "./adapters/index.js";

export async function startDaemon({ approver, home, config, adapters, socketPath, port, log = () => {} } = {}) {
  if (!approver) throw new Error("startDaemon: approver is required");
  const h = ensureHome(home);
  const cfg = config || loadConfig(h);
  const audit = new AuditLog(join(h, "audit.jsonl"));
  const ext = new ExtLink({ home: h, port: port ?? cfg.port, approver, audit });
  await ext.start();
  const broker = new Broker({ approver, adapters: adapters || createAdapters({ ...cfg, home: h }), extLink: ext, audit, config: cfg });
  const sockPath = socketPath || agentSocketPath(h);
  let agents;
  try {
    agents = await new AgentServer({ broker, audit, path: sockPath }).start();
  } catch (e) {
    await ext.close();
    broker.close();
    throw e;
  }
  audit.append({ event: "broker.start", approver: approver.name, adapters: [...broker.adapters.keys()], port: ext.port });
  log(`blindfill broker ready: agents on ${sockPath}, extension on 127.0.0.1:${ext.port}, approval by ${approver.name}`);
  return {
    broker, ext, agents, audit, home: h, socketPath: sockPath,
    async close() {
      broker.close();
      await agents.close();
      await ext.close();
      audit.append({ event: "broker.stop" });
    },
  };
}
