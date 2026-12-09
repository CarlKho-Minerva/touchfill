# touchfill

Let an AI agent sign in with your saved logins without ever seeing them.

An agent that books, files or checks things for you sooner or later hits a sign-in page. Today you
either paste the password into the chat, where it stays in a transcript and maybe a log, or you let
the agent drive a browser where your password manager pops up and fills things the agent can then
read. touchfill puts a small broker between the two. The agent asks for a login and says why. Your
computer shows you that request, and you approve it with your fingerprint. A browser extension fills
the form and submits it. The agent gets back the login's title, the username and whether the sign-in
worked, and never the password.

It's an open, vendor-neutral version of the pattern 1Password shipped in July 2026 as "1Password for
Claude": a biometric prompt for each task, the fill done by a browser extension outside the agent's
view, only metadata back to the agent, a check of the page after every fill, and filled values wiped
if the submit fails. 1Password's version works with 1Password vaults and the agents 1Password
partners with. touchfill works with any
agent that speaks MCP or can run a command (Claude Code in a terminal, Codex, pi and others) and with
three password managers: Proton Pass, KeePassXC and Bitwarden.

One thing to know before you rely on it: touchfill keeps passwords out of everything an agent
normally reads, but it isn't a sandbox. An agent that can run any shell command as you, or that has
full DevTools control of your browser, can still go looking. [Limits, honestly](#limits-honestly)
has the details.

```
 agent ──MCP or CLI──▶ broker ──asks──▶ Touch ID / Windows Hello prompt ◀── you
   ▲                     │  reads the login only after you approve
   │                     ▼
   │               password manager (pass-cli, keepassxc-cli, bw)
   │                     │  sealed for the extension, never stored
   │                     ▼
   └── title, username, ── browser extension ──fills and submits──▶ the website
       "signed in"          (checks nothing leaked, clears on failure)
```

## What the agent gets, and what it never gets

| The agent gets | The agent never gets |
|---|---|
| The login's title, username and saved websites | The password |
| Whether you approved, denied or didn't answer | The one-time code |
| Whether the sign-in went through, and why not if it didn't | Any way to approve on your behalf |
| A grant id that stops working when the task ends or the time runs out | A way to ask for more fills once the grant is gone |

Ending a grant stops further fills. It doesn't sign the browser out of a site the agent already
signed in to; that session belongs to the site.

The tests plant random canary passwords and one-time codes in the vault, run every sign-in scenario,
and then look for those canaries, plain, base64 and URL-encoded, in everything the agent side could
touch: the MCP server's output, the command line's output, the broker's files and audit log, the
page's address, title, text, fields and accessibility tree, and the browser console.

## How a sign-in goes

1. The agent calls `request_login` with a site and a one-line reason.
2. The broker looks up matching logins by metadata only and shows you a prompt: which agent, which
   site, its reason (labelled as the agent's own words), and a list of the matching logins. You pick
   one and confirm with Touch ID. Deny, or let it time out, and nothing else happens.
3. The agent gets a grant for that login, scoped to its session and good for 30 minutes by default.
   While it holds the grant, the extension hides other password managers' pop-ups in that tab, so
   the agent can't click one into filling something.
4. The agent calls `fill_login`. Only now does the broker read the password from your password
   manager, seal it for the extension and forget it.
5. The extension fills the form, follows two-step pages (email first, then password, then a one-time
   code), submits, and waits for the page to move on. It refuses sign-up forms, forms that would send
   the password in the address bar and forms that post to an insecure address. If the password shows
   up anywhere on the page, it removes it and stops. If the form never submits, it clears what it
   filled.
6. The agent hears `signed_in`, `rejected`, `needs_code` or another plain outcome. When it calls
   `end_task`, or disconnects, every grant in its session ends.

Every request, approval, denial and fill goes into a hash-chained audit log in `~/.touchfill/`
(`touchfill audit --verify` notices an edited or deleted line). The log never holds a password.

## Install

You need Node 22 or newer and a Chromium-based browser that can load an unpacked extension.

```sh
curl -LO https://github.com/CarlKho-Minerva/touchfill/releases/download/v0.1.0/touchfill-0.1.0.tgz
shasum -a 256 touchfill-0.1.0.tgz   # compare with the checksum on the release page
npm install -g ./touchfill-0.1.0.tgz
```

That's the packed release, the same files as the tag. (npm 12 refuses to install straight from a
URL or a git repository unless you opt in, which is why the file is downloaded first.) To work on it instead, clone it and install the
folder: `git clone https://github.com/CarlKho-Minerva/touchfill && npm install -g ./touchfill`.

### 1. Tell it about your password manager

Create `~/.touchfill/config.json` with one or more adapters.

**Proton Pass**, through Proton's own `pass-cli`. Give touchfill its own Proton Pass agent with read
access to one vault, logged in with its own session folder, so it never uses your personal CLI
session. Proton records every read touchfill makes, with its reason, in that agent's audit log
(`pass-cli agent monitor touchfill`).

```sh
pass-cli agent create touchfill --vault Personal --expiration 1m
PROTON_PASS_SESSION_DIR=~/.touchfill/proton pass-cli login --pat <the token it printed>
```

```json
{ "adapters": [ { "type": "proton", "vault": "Personal", "sessionDir": "~/.touchfill/proton" } ] }
```

**KeePassXC**, through `keepassxc-cli` and a local `.kdbx` file. Use a key file, a command that
prints the database password (it goes to keepassxc-cli on stdin, never as an argument), or both.

```json
{ "adapters": [ { "type": "keepassxc", "database": "/Users/you/vault.kdbx",
    "passwordCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-kdbx"] } ] }
```

**Bitwarden** (or Vaultwarden), through `bw`. Unlock it yourself and give touchfill the session key,
through the broker's environment (`BW_SESSION`) or a command that prints it.

```json
{ "adapters": [ { "type": "bitwarden",
    "sessionCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-bw"] } ] }
```

Other settings: `grantMinutes` (default 30, at most 480), `approvalTimeoutSeconds` (default 120),
`port` (default 47017) and, on macOS, `approval.macos`: `biometrics` (Touch ID only, the default),
`biometrics-or-watch`, or `owner` (Touch ID, falling back to the Mac's password). Nothing in the
config, the environment or a command line can turn approval off; a config key that tries is an
error.

### 2. Start the broker

```sh
touchfill doctor           # can this computer show the approval prompt?
touchfill install-launchd  # macOS: start the broker at login, inside your session
touchfill daemon           # or run it in the foreground
```

On macOS the broker has to run in your login session for Touch ID to prompt, which is what
`install-launchd` sets up.

### 3. Load and pair the extension

Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick the
`extension` folder inside the installed package (run `npm root -g`; it's `touchfill/extension` in
there). The extension's options page shows a six-digit pairing code. The broker
asks you to approve the pairing with Touch ID and shows the same code; approve only if they match.
The extension remembers that broker's key and won't talk to a different one until you choose
**Forget pairing**.

### 4. Connect your agent

Claude Code:

```sh
claude mcp add touchfill -- touchfill-mcp
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.touchfill]
command = "touchfill-mcp"
```

Any other MCP client: run `touchfill-mcp` over stdio. It offers five tools: `request_login`,
`fill_login`, `list_grants`, `end_task` and `touchfill_status`.

Agents without MCP can use the command line:

```sh
touchfill request github.com --reason "open the failing CI run" --tab https://github.com/login
export TOUCHFILL_SESSION=<the session it printed>
touchfill fill <grant> --tab https://github.com/login
touchfill end
```

## Security

The short version: touchfill keeps your passwords out of everything an agent normally reads (its
context, its tool results, logs, files, command lines and the page it looks at) and makes approval
something only a person at the computer can give. It isn't a sandbox. The full threat model, with
what each part defends against and what it doesn't, is in [docs/threat-model.md](docs/threat-model.md).
To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Limits, honestly

- **An agent that runs shell commands as you can read what you can.** That includes your password
  manager's CLI session, the broker's key files and the extension's storage. touchfill stops the
  password from reaching the agent through the paths it normally uses; it doesn't stop a program
  that sets out to dig it out of your account. For that boundary, run the agent as a different
  operating-system user or in a container, and keep the broker and the browser in your own account.
- **An agent that controls your browser through the DevTools protocol has a lot of power.** It could
  attach to the extension or read the page during the second or so the password is in a field.
  touchfill checks and cleans the page after every fill, but it can't take that power away. Agents
  that work from screenshots or an accessibility snapshot fit this design better.
- **The website gets your password.** That's the point of signing in. Site matching (exact host or a
  subdomain of a saved one, https only except on your own machine, the saved port) keeps a
  look-alike address from getting it.
- **The password is briefly in memory** in the broker and the extension, and JavaScript can't wipe
  memory on demand.
- **Hiding other password managers' pop-ups is best effort.** It knows the common ones by name and
  hides any extension frame drawn into the page; a new design could slip past.
- **Top-level pages only.** A sign-in form inside a frame (some single sign-on pages) won't fill.
- **No passkeys.** Passwords and one-time codes only.
- **macOS has Touch ID; Windows Hello is experimental; Linux has no approval prompt yet,** so on Linux
  the broker refuses every request. That's deliberate: no prompt means no approval.
- **Tested in Chromium.** Chrome, Edge, Brave and other Chromium browsers that can load an unpacked
  extension should work, but only Chromium is in the test suite.

## Relationship to other products

touchfill isn't made, endorsed or reviewed by Proton, KeePassXC, Bitwarden, 1Password, Anthropic,
OpenAI or anyone else named here. It uses each password manager's own public command-line tool.

Some agent apps have their own rules about which password-manager integrations their agents may
use. Whether a third-party broker like this one fits a given app's rules is for the company that
makes the app to decide. touchfill makes no claim that it does, and it isn't a way around any of
them. It's built for agents that have no password-manager integration of their own: Claude Code in
a terminal, Codex, pi and similar tools.

Other open-source projects work on the same problem. One, also MIT licensed, is
[blindfill](https://github.com/mics8128/blindfill), which drives a browser of its own, runs in more
browsers than touchfill and handles passkeys. touchfill was briefly called blindfill too,
by coincidence, and was renamed on its first day to keep the two apart.

## Tests

```sh
npm test            # unit tests: broker, sealing, audit chain, adapters, MCP and CLI leak checks
npm run test:e2e    # the real extension in Chromium against a local login site
```

The browser tests need `npx playwright install chromium` first. They use only a website the test
starts on 127.0.0.1 and passwords the test generates. The KeePassXC tests run when `keepassxc-cli` is
installed. CI runs everything on Linux, builds the Touch ID helper on macOS, and runs the unit tests
on Windows.

## License

MIT. Copyright 2026 Carl Kho.
