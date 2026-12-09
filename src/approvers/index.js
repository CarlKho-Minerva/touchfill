// The approver decides every request. Production code picks it from the operating system and nothing
// else: no config key, command-line flag or environment variable can choose a different one, and none
// of them can make it answer yes. Tests hand the Broker their own approver object directly
// (test/helpers/fake-approver.js); that file is not part of the published package.

import { macosApprover } from "./macos.js";
import { windowsApprover } from "./windows.js";

export function unavailableApprover(detail) {
  return {
    name: "none",
    async ask() {
      return { decision: "unavailable", itemIds: [], detail };
    },
    async probe() {
      return { available: false, detail };
    },
  };
}

export function platformApprover(config) {
  if (process.platform === "darwin") return macosApprover(config);
  if (process.platform === "win32") return windowsApprover(config);
  return unavailableApprover(`blindfill has no approval prompt for ${process.platform} yet, so it denies every request`);
}

export { parseAnswer } from "./answer.js";
