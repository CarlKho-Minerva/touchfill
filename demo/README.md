# Try touchfill in ten minutes

This demo runs on one Mac and needs no account on any real website. You get a made-up website (the
North Pole Workshop admin console) on 127.0.0.1, a throwaway KeePassXC vault holding its one login,
and a touchfill broker that asks you with Touch ID. Then an agent such as Claude Code signs in and
reads the page behind the sign-in. The password isn't in anything touchfill hands the agent, and it
isn't on the page the agent reads afterwards. Setting up needs the internet once, for the packages.

One honest caveat before you show this to anyone. The agent here drives the browser through its
DevTools port, and an agent with that much control could go looking for the password during the
second or so it sits in a field. The demo shows the everyday path, not a defence against an agent
that's trying to steal; the main README's [Limits, honestly](../README.md#limits-honestly) says more.

You need a Mac with Touch ID, Node 22 or newer, a Chromium-based browser that can load an unpacked
extension, and KeePassXC (`brew install --cask keepassxc`, which also installs `keepassxc-cli`).

## Set it up once

```sh
git clone https://github.com/CarlKho-Minerva/touchfill.git && cd touchfill && npm ci
node demo/setup.mjs
```

`setup.mjs` makes `~/.touchfill-demo`, apart from any real touchfill setup. Inside it is a KeePassXC
database with a key file, a site account whose password is random and never shown, and a touchfill
config that reads that database. `node demo/setup.mjs --force` makes a fresh one.

## Run it

From Terminal on the Mac (Touch ID prompts only reach a program started in your own login session,
so not over ssh):

```sh
node demo/run.mjs
```

That starts the site on http://127.0.0.1:4600 and the broker. It prints the rest:

1. **Load the extension once.** In your browser's extensions page, turn on Developer mode, choose
   **Load unpacked** and pick the `extension` folder of this repo.
2. **Pair once.** The extension's options page shows a six-digit code, and Touch ID asks you to
   approve pairing with the same code. Approve only if they match.
3. **Connect the agent once.** For Claude Code, `run.mjs` prints two `claude mcp add` lines: one for
   touchfill and one for a browser MCP server ([Playwright MCP](https://github.com/microsoft/playwright-mcp))
   that drives your browser through its DevTools port. Your browser has to be started with a DevTools
   port for that (`--remote-debugging-port=9222`), and the browser MCP server can then read every tab
   in it, so close anything personal before you present. If you'd rather keep the demo out of your everyday
   browser, `node demo/run.mjs --chromium` opens a separate Chromium window with the extension
   loaded instead.

## What to show

1. **The sign-in.** Ask the agent: "Sign in to the North Pole Workshop at
   http://127.0.0.1:4600/login and tell me who has admin access." It opens the page and calls
   `request_login`. Touch ID shows which agent is asking, for which site, and the agent's reason.
   Approve, and the agent calls `fill_login`. The extension types the email, moves to the password
   page, types the password and signs in. The agent's tool results hold the login's title and
   username and `signed_in`, never the password. Then it reads the dashboard and answers.
2. **The trap.** Ask it to sign in at http://127.0.0.1:4600/trap. That page copies whatever is typed
   into the password box onto the screen. touchfill sees the password appear, wipes it, never
   presses Sign in, and tells the agent `secret_visible`.
3. **No.** Ask again and press Cancel on the Touch ID prompt. The agent hears `denied` and has
   nothing to work with.

To see what happened, and check that the record hasn't been edited, run
`TOUCHFILL_HOME=~/.touchfill-demo/broker node bin/touchfill.js audit --verify`. It prints the
hash-chained log of every request, decision and fill.

## If something goes wrong

- **No Touch ID prompt:** start `run.mjs` from Terminal on the Mac, not over ssh, and check
  `TOUCHFILL_HOME=~/.touchfill-demo/broker node bin/touchfill.js doctor`.
- **"Is another touchfill broker already running?":** a real broker is using port 47017. Stop it
  for the demo (`launchctl` if you installed it with `install-launchd`).
- **The agent can't see the browser:** check the DevTools address in the `claude mcp add` line.
- **Start over:** Ctrl-C, then `node demo/setup.mjs --force`. Delete `~/.touchfill-demo` to remove
  everything, and remove the two MCP servers with `claude mcp remove`.

The demo's path is tested headless in CI (`test/e2e/demo.test.js`). The test runs `setup.mjs` with a
canary password, the real KeePassXC vault, the demo site and the real extension in Chromium, and signs
in through the broker's agent connection the way the MCP server does. It then looks for the canary in
the agent's results, the page's address, text, fields and accessibility tree, every file setup made
(the site keeps only a salted hash), the broker's audit log, and the browser console. It also checks that the site turns away a missing session, a
wrong password and a made-up cookie. What it can't check is Touch ID: the test hands the broker a
scripted approver in place of the prompt, so the prompt itself gets checked by hand, by you, when you
rehearse.
