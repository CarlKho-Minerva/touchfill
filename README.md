# touchfill

Let an AI agent sign in with your saved logins without ever seeing the passwords.

An agent that books, files or checks things for you sooner or later hits a sign-in page. If the agent has no password-manager
integration of its own, you either paste the password into the chat, where it stays in a transcript and maybe a log, or you let
the agent drive a browser where your password manager pops up and fills things the agent can then
read. touchfill puts a small broker between the two. The agent asks for a login and says why. Your
computer shows you that request, and you approve it with your fingerprint. A browser extension fills
the form and submits it. The agent gets back the login's title, the username and whether the sign-in
worked, and never the password.

touchfill was built for Proton Pass. Proton gives agents [access tokens](https://proton.me/support/pass-access-tokens):
an agent reads logins through Proton's command-line tool, `pass-cli`, and Proton records every read
with the reason the agent gave. But the agent receives the password itself, and as of December 2026
Proton has no way to fill a login for an agent instead.
[A request for exactly that](https://protonmail.uservoice.com/forums/953584-proton-pass-authenticator/suggestions/51603206-let-ai-agents-sign-in-without-receiving-credential)
has been on Proton's feedback board since August 2026. touchfill fills the login from your Proton
Pass vault and keeps the password away from the agent. It works with KeePassXC and Bitwarden too.

It's an open, vendor-neutral version of the pattern 1Password shipped in July 2026 as
[1Password for Claude](https://1password.com/press/2026/july/1password-for-claude) and widened in
October as [1Password for Agents](https://1password.com/press/2026/october/1password-for-agents-trust-layer-personal-ai-agents).
In 1Password's own description ([security notes](https://support.1password.com/1password-claude-security/)),
you approve each request in the 1Password desktop app, its browser extension fills the login, the
agent gets item metadata and success or failure, and filled values are cleared if the submission
fails. touchfill does the same things its own way, for any agent that speaks MCP or can run a
command (Claude Code in a terminal, Codex, pi and others). If your logins are in 1Password and your
agent is one 1Password supports, use 1Password's own integration.

One thing to know before you rely on it: touchfill keeps passwords out of everything an agent
normally reads, but it isn't a sandbox. An agent that can run any shell command as you, or that has
full DevTools control of your browser, can still go looking. [Limits, honestly](#limits-honestly)
has the details.

```
 agent ──MCP or CLI──▶ broker ──asks──▶ Touch ID / Windows Hello prompt ◀── you
   ▲                     │  fills a login only after you approve
   │                     ▼
   │               password manager (pass-cli, keepassxc-cli, bw, op)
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
| Whether a login has a one-time code saved (not with 1Password, which doesn't say), and the page's address after a fill | Anything else stored in the vault item |

Ending a grant stops further fills. It doesn't sign the browser out of a site the agent already
signed in to; that session belongs to the site.

The tests plant random canary passwords and one-time codes in the vault, run the sign-in scenarios in the test suite,
and then look for those canaries, plain, base64 and URL-encoded, in everything the agent side could
touch: the MCP server's output, the command line's output, the broker's files and audit log, the
page's address, title, text, fields and accessibility tree, and the browser console. Positive
controls plant a canary on purpose, in each part of the page an agent reads and in each encoding the
search knows, and check that the search finds it, so "nothing found" can't just mean the search
wasn't looking. All of this checks what's left after
each step, not what an agent with DevTools could catch mid-fill ([Limits, honestly](#limits-honestly)).

## How a sign-in goes

1. The agent calls `request_login` with a site and a one-line reason.
2. The broker looks up the logins saved for that site and keeps only their titles, usernames and
   websites. KeePassXC and 1Password hand it just that. Proton Pass's and Bitwarden's command-line
   tools hand back whole items, passwords included, so the broker drops everything else as soon as it
   reads them and sends none of it anywhere. Then it shows you a prompt: which agent, which
   site, its reason (labelled as the agent's own words), and a list of the matching logins. You pick
   one and confirm with Touch ID. Deny, or let it time out, and nothing else happens.
3. The agent gets a grant for that login, scoped to its session and good for 30 minutes by default.
   While it holds the grant, the extension hides other password managers' pop-ups in that tab, so
   the agent can't click one into filling something.
4. The agent calls `fill_login`. Only now does the broker ask your password manager for the password
   it will fill, seal it for the extension and forget it.
5. The extension fills the form, follows two-step pages (email first, then password, then a one-time
   code), submits, and waits for the page to move on. It refuses sign-up forms, forms that would send
   the password in the address bar and forms that post to an insecure address. If the password shows
   up anywhere on the page other than the password box it filled, it removes it and stops. If the
   form never submits, it clears what it filled.
6. The agent hears `signed_in`, `rejected`, `needs_code` or another plain outcome. When it calls
   `end_task`, or disconnects, every grant in its session ends.

Every request, approval, denial and fill goes into a hash-chained audit log in `~/.touchfill/`
(`touchfill audit --verify` notices an edited or deleted line). The log never holds a password.

## Install

To watch it work, [the demo](https://github.com/CarlKho-Minerva/touchfill/tree/main/demo) runs a made-up
website on one Mac in about ten minutes, with its one login in your Proton Pass or in a throwaway
KeePassXC vault.

You need Node 22 or newer, a Chromium-based browser that can load an unpacked extension, and a
computer that can show the approval prompt: a Mac with Touch ID, or (experimental) Windows Hello.
On Linux the broker installs but refuses every request, because it has no prompt to ask you with.

```sh
curl -LO https://github.com/CarlKho-Minerva/touchfill/releases/download/v0.1.2/touchfill-0.1.2.tgz
shasum -a 256 touchfill-0.1.2.tgz   # compare with the checksum on the release page
npm install -g ./touchfill-0.1.2.tgz
```

That's the packed release, the same files as the tag. (npm 12 refuses to install straight from a
URL or a git repository unless you opt in, which is why the file is downloaded first.) To work on it instead, clone it and install the
folder: `git clone https://github.com/CarlKho-Minerva/touchfill && npm install -g ./touchfill`.

### 1. Tell it about your password manager

touchfill reads its password managers from `~/.touchfill/config.json`. For Proton Pass, one command writes that
file for you; for the others, add the adapter shown below to it.

**Proton Pass**, through Proton's own `pass-cli` (2.7 or later). touchfill uses a Proton Pass agent
of its own, with its own session folder, so it never touches your personal CLI session. Make it in
one step, from a terminal where you're signed in to `pass-cli` as yourself:

```sh
touchfill setup proton --vault Personal
```

That creates an agent named `touchfill` that can read that vault for a month (`--expiration` takes
`1h` up to `1y`). It saves the agent's token in your Mac's login keychain, or with `--token-file`
(and on Windows and Linux) in a file only you can read. Then it logs the agent in and adds the
adapter to `config.json`. The token is never printed and never put on a command line. Proton ends
an agent's session after two hours, and touchfill logs back in by itself with the saved token. Run
`touchfill setup proton --renew` before the token expires. Proton keeps its own record of every read
touchfill makes, with the reason touchfill gave: `pass-cli agent monitor touchfill`.

pass-cli lists logins by title only, so touchfill opens the logins whose title names the site
("news.ycombinator.com", "Google") and checks their saved websites. Logins that Proton Pass's own
browser extension saved are titled that way already. If touchfill says no saved login fits a site
you know is there, put the site's name in that login's title.

On a Mac the adapter it writes looks like this:

```json
{ "adapters": [ { "type": "proton", "vault": "Personal", "sessionDir": "~/.touchfill/proton",
    "tokenCommand": ["security", "find-generic-password", "-a", "touchfill", "-s", "touchfill-proton", "-w"] } ] }
```

**KeePassXC**, through `keepassxc-cli` and a local `.kdbx` file. Use a key file, a command that
prints the database password (it goes to keepassxc-cli on stdin, never as an argument), or both.

```json
{ "adapters": [ { "type": "keepassxc", "database": "/Users/you/vault.kdbx",
    "passwordCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-kdbx"] } ] }
```

**Bitwarden**, through `bw`. Unlock it yourself and give touchfill the session key,
through the broker's environment (`BW_SESSION`) or a command that prints it. If your `bw` is logged
in to a self-hosted Vaultwarden server, it should work the same way, but that hasn't been tested.

```json
{ "adapters": [ { "type": "bitwarden",
    "sessionCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-bw"] } ] }
```

**1Password** works too, through its `op` tool: `{ "type": "1password", "vault": "Agents" }`, set up as in [docs/1password.md](docs/1password.md). It's tested only against a stand-in built from 1Password's documented output.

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

If you deny the pairing, or nobody answers the prompt, that browser stops asking; its options page
says so and offers **Pair again**, which asks once more with a new key. Each browser profile with
the extension loaded has its own key and pairs separately, so load it only in the profile your agent
uses.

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

### Is touchfill's prompt the password manager's own approval?

No, and that matters for one kind of rule. Some agent apps allow a credential tool only when you
approve each item in the password manager's own interface and the password manager hands the value
over directly, so the agent never sees it. The instructions Claude's desktop app gives Claude are
worded this way. touchfill's approval
is its own prompt (Touch ID or Windows Hello), and the value comes from the broker, which reads it
through the manager's command-line tool. So as built, touchfill most likely doesn't meet a rule
worded like that. Whether a third-party broker can ever count is the app maker's decision.

For Proton Pass, the nearest thing today is Proton's own access control. You decide in Proton which
vaults the agent can read (in the web app's access-token settings, or with `pass-cli`), and with
`pass-cli agent access grant` you can give it single logins instead of a whole vault. Proton then
logs every read with its reason. That makes the choice of logins Proton's, made ahead of time, but
the moment of approval and the fill are still touchfill's. (touchfill hasn't been tested with an
agent that has single-item grants only.) What would settle it is Proton filling a login for an
agent itself, the way 1Password's extension does. Proton doesn't offer that yet.

### Other open-source projects

Other open-source projects work on the same problem. Two, both MIT licensed:
[pass-broker](https://github.com/asafelobotomy/pass-broker) does something close for Proton Pass on
Linux. An assistant connects to it as a remote MCP server and drives a browser on your computer
through redacted tools, and you approve each use from a desktop notification.
[blindfill](https://github.com/mics8128/blindfill) drives a browser of its own, runs in more
browsers than touchfill and handles passkeys. touchfill was briefly called blindfill too, by
coincidence, and was renamed on its first day to keep the two apart.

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
