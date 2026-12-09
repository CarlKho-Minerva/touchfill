# Try touchfill in ten minutes

This demo runs on one Mac and needs no account on any real website. You get a made-up website (the
North Pole Workshop admin console) on 127.0.0.1, one demo login for it in your Proton Pass, and your
touchfill broker asking you with Touch ID. Then an agent such as Claude Code signs in and reads the
page behind the sign-in. The password isn't in anything touchfill hands the agent, and it isn't on the
page the agent reads afterwards. You need the internet for the packages, and for Proton Pass while
you present; if Proton Pass is unreachable on the day, there's a KeePassXC backup (see below).

No Proton Pass? The same demo runs on a throwaway KeePassXC vault instead (see the end).

One honest caveat before you show this to anyone. The agent here drives the browser through its
DevTools port, and an agent with that much control could go looking for the password during the
second or so it sits in a field. The demo shows the everyday path, not a defence against an agent
that's trying to steal; the main README's [Limits, honestly](../README.md#limits-honestly) says more.

You need a Mac with Touch ID, Node 22 or newer, a Chromium-based browser that can load an unpacked
extension, and touchfill already set up with Proton Pass (`touchfill setup proton`, then
`touchfill install-launchd`; the main README walks through it). KeePassXC
(`brew install --cask keepassxc`) is optional and gives you a backup for the day.

## Set it up once

```sh
git clone https://github.com/CarlKho-Minerva/touchfill.git && cd touchfill && npm ci
node demo/setup.mjs
```

`setup.mjs` adds one login to the Proton Pass vault your touchfill agent reads: "North Pole Workshop
(demo, 127.0.0.1)", user `ada.frost@workshop.test`, with a random password nobody sees. It does that
in your own pass-cli session, because touchfill's agent can read the vault but not add to it, and it
hands the password to pass-cli on stdin, never on a command line. The title names the address
because touchfill finds Proton Pass logins by their titles. Running setup again (`--force`) reuses
that login and never edits it; to start over, delete it in the Proton Pass app first.

It also makes `~/.touchfill-demo`, holding the site's account (the email and a salted hash of the
password) and, if KeePassXC is installed, a KeePassXC copy of the same login for a backup.

## Run it

From Terminal on the Mac (Touch ID prompts only reach a program started in your own login session,
so not over ssh):

```sh
node demo/run.mjs
```

That starts the site on http://127.0.0.1:4600 and checks your broker is answering. It prints the rest:

1. **The extension.** If your browser doesn't have touchfill's extension yet: open its extensions
   page, turn on Developer mode, choose **Load unpacked** and pick the `extension` folder of this
   repo. The extension's options page shows a six-digit code, and Touch ID asks you to approve
   pairing with the same code. Approve only if they match.
2. **Connect the agent once.** For Claude Code, `run.mjs` prints two `claude mcp add` lines: one for
   touchfill and one for a browser MCP server ([Playwright MCP](https://github.com/microsoft/playwright-mcp))
   that drives your browser through its DevTools port. Your browser has to be started with a DevTools
   port for that (`--remote-debugging-port=9222`), and the browser MCP server can then read every tab
   in it, so close anything personal before you present. If you'd rather keep the demo out of your
   everyday browser, `node demo/run.mjs --chromium` opens a separate Chromium window with the
   extension loaded instead (it pairs once, like any browser).

## What to show

1. **The sign-in.** Ask the agent: "Sign in to the North Pole Workshop at
   http://127.0.0.1:4600/login and tell me who has admin access." It opens the page and calls
   `request_login`. Touch ID shows which agent is asking, for which site, and the agent's reason.
   Approve, and the agent calls `fill_login`. touchfill reads the password from Proton Pass and the
   extension types the email, moves to the password page, types the password and signs in. The
   agent's tool results hold the login's title and username and `signed_in`, never the password.
   Then it reads the dashboard and answers.
2. **Proton's own record.** `pass-cli agent monitor touchfill` lists every read touchfill's agent
   made, each with the reason touchfill gave Proton.
3. **The trap.** Ask it to sign in at http://127.0.0.1:4600/trap. That page copies whatever is typed
   into the password box onto the screen. touchfill sees the password appear, wipes it, never
   presses Sign in, and tells the agent `secret_visible`.
4. **No.** Ask again and press Deny, or cancel Touch ID. The agent hears `denied` and has nothing to
   work with.

To see what happened, and check that the record hasn't been edited, run
`node bin/touchfill.js audit --verify`. It prints the hash-chained log of every request, decision and fill.

## If Proton Pass is unreachable on the day

Ctrl-C, then `node demo/run.mjs --backup`. It adds the KeePassXC copy of the demo login to your broker
and restarts the broker, which keeps its key, so the extension stays paired. Touch ID then lets you
choose "North Pole Workshop (demo, KeePassXC)". Ctrl-C takes the backup out again and restarts the
broker once more. If the demo crashes before it can, the next plain `node demo/run.mjs` takes the
leftover backup out.

## If something goes wrong

- **No Touch ID prompt:** start `run.mjs` from Terminal on the Mac, not over ssh, and check
  `node bin/touchfill.js doctor`.
- **"no saved login fits 127.0.0.1":** the demo login isn't in the vault your touchfill agent reads.
  `node demo/setup.mjs --force` says which vault it used.
- **"no touchfill broker is answering":** `node bin/touchfill.js install-launchd`, or run
  `node bin/touchfill.js daemon` in another terminal.
- **The agent can't see the browser:** check the DevTools address in the `claude mcp add` line.
- **Set up again:** Ctrl-C, then `node demo/setup.mjs --force`, which keeps the demo login in Proton
  Pass and its password. For a new password, delete that login in the Proton Pass app first. To
  remove everything, delete `~/.touchfill-demo` and the demo login, and remove the two MCP servers
  with `claude mcp remove`.

## Without Proton Pass: the KeePassXC demo

This one makes a throwaway KeePassXC database and a separate broker in `~/.touchfill-demo/broker`,
apart from any real touchfill setup, and `run.mjs` starts that broker too. It needs port 47017, so
if you run a real broker, stop it first: `launchctl bootout gui/$(id -u)/com.touchfill.broker`. The
extension remembers one broker, so switching to the demo broker and back each means pressing Forget
pairing on its options page and pairing again. On a Mac already set up with Proton Pass, the
`--backup` route above avoids that.

```sh
node demo/setup.mjs --backend keepassxc
node demo/run.mjs
```

## How it's tested

Both paths run headless in CI. `test/e2e/demo-proton.test.js` runs `setup.mjs` against a stand-in for
pass-cli with a canary password, then the demo site and the real extension in Chromium, and signs in
through the broker's agent connection the way the MCP server does. `test/e2e/demo.test.js` does the
same with a real KeePassXC vault. Both then look for the canary in the agent's results, the page's
address, text, fields and accessibility tree, every file setup made (the site keeps only a salted
hash), the broker's files and audit log, and the browser console; the Proton one also checks
pass-cli's arguments. `test/unit/demo-setup.test.js` checks that setup adds the login in your own
session, not the agent's, and reuses it instead of editing it. What none of them can check is Touch
ID: the tests hand the broker a scripted approver in place of the prompt, so the prompt itself gets
checked by hand, by you, when you rehearse.
