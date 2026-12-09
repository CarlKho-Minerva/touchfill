// Build the adapters named in config.json. Every adapter has the same four members:
//   name                  a short label, which prefixes item ids ("proton:abc123")
//   status()              { ok, detail }
//   search(host)          metadata only: [{ id, title, username, urls, hasTotp }]
//   getSecret(id, {reason})  { username, password, totp }; called only for an approved fill

import { ProtonPassAdapter } from "./proton.js";
import { KeePassXCAdapter } from "./keepassxc.js";
import { BitwardenAdapter } from "./bitwarden.js";
import { OnePasswordAdapter } from "./onepassword.js";

export { ProtonPassAdapter, KeePassXCAdapter, BitwardenAdapter, OnePasswordAdapter };

export function createAdapters(config) {
  const out = [];
  const names = new Set();
  for (const spec of config.adapters || []) {
    let a;
    if (spec.type === "proton") a = new ProtonPassAdapter({ ...spec, home: config.home });
    else if (spec.type === "keepassxc") a = new KeePassXCAdapter(spec);
    else if (spec.type === "bitwarden") a = new BitwardenAdapter(spec);
    else if (spec.type === "1password") a = new OnePasswordAdapter(spec);
    else throw new Error(`config.json: unknown adapter type ${JSON.stringify(spec.type)} (proton, keepassxc, bitwarden or 1password)`);
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(a.name)) throw new Error(`config.json: adapter name ${JSON.stringify(a.name)} must be short lowercase letters`);
    if (names.has(a.name)) throw new Error(`config.json: two adapters are named ${a.name}; give one a "name"`);
    names.add(a.name);
    out.push(a);
  }
  return out;
}
