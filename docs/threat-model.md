# touchfill threat model

This page says what touchfill protects, from whom, how, and where it stops. If you find a way
around anything listed under "defended", please report it (see [SECURITY.md](../SECURITY.md)).

## What we're protecting

1. **Your saved passwords and one-time codes.** The main asset.
2. **The decision to use one.** Only you, at your computer, should be able to say yes.
3. **The record of what happened.** You should be able to see afterwards which agent used which
   login, on which site, and when.

## The parts and who trusts whom

| Part | Runs as | Holds secrets? | Trusted for |
|---|---|---|---|
| The agent (Claude Code, Codex, pi, a script) | you, or another account | never | nothing |
| `touchfill-mcp` and the `touchfill` command | the agent's process | never | passing requests along |
| The broker (`touchfilld`) | you | briefly, in memory: while it reads and seals one fill, and, for Proton Pass and Bitwarden, while it picks titles and usernames out of search results | matching sites, asking you, sealing |
| The approval prompt (Touch ID helper, Windows Hello) | you, on your screen | no | showing you the request, taking your yes |
| Your password manager's CLI | you | yes | storing secrets |
| The browser extension | your browser | in memory and in the form, from the fill until the page moves on (at most about ten seconds) | filling the page, checking it after |
| The website | someone else | gets the password it asked for | nothing beyond that |

Everything the agent sends is an untrusted claim: the site it names, the reason it gives, the name
it calls itself. The broker cleans that text (control characters, bidirectional overrides,
zero-width characters and line separators are stripped, length is capped) and the prompt shows the
reason and the agent's name labelled as the agent's own words.

## Defended

**The agent reading the password through its own channels.** The agent talks to the broker over a
local socket (a named pipe on Windows). No reply on that socket ever contains a password or code:
search returns title, username and websites; fill returns an outcome. Adapter errors are replaced
with a generic message before they reach the agent, so a password manager that echoes a secret in
an error can't leak it that way. Tests plant canary secrets and look for them, plain, base64 and
URL-encoded, in every reply, in the MCP server's and CLI's output, in the broker's files and audit
log, and in the browser console.

**The agent reading the password off the page.** The fill happens inside the extension. Before
submitting, it checks the page address, title, visible text, other fields and element attributes
for the password; if it's there (for example a page that copies what you type into visible text),
the extension removes it, clears the fields and reports `secret_visible` without submitting. After
submitting it waits up to ten seconds for the page to move on or for the values to leave the form;
if neither happens, it clears what it filled. The browser tests read the page the way a
DevTools-driving agent would (address, title, HTML, field values, text, accessibility tree) after
every scenario and find no canary.

**Approving without a person.** Approval comes only from the operating system's own prompt: Touch ID
(or, if you configure it, an Apple Watch or the Mac's password) through LocalAuthentication on
macOS, Windows Hello on Windows. The helper prints "approve" in exactly one place, inside the
success branch of that check. There's no flag, environment variable, config key or command that
approves, and a config key that looks like an attempt (`autoApprove`, `skipApproval` and the like)
is an error. On an operating system with no supported prompt, the broker refuses everything. Tests
check all of this in the source and by running the shipped daemon.

**A look-alike site.** A login matches a page only when the page's host equals a saved host or is a
subdomain of one (a leading `www.` is ignored), the page uses https (plain http only on your own
machine: localhost, 127.0.0.1, ::1, `*.localhost`), and the port matches. A saved https site never
matches an http page. The extension checks again before every fill step, against the tab's real
address rather than the one the agent named, and the code that writes into the page refuses unless
the page is still on exactly the origin that was just checked, so a tab that moves at the last
moment gets nothing.

**Forms that would leak.** The extension refuses sign-up and change-password forms (a form with two
password boxes, or a box marked `autocomplete="new-password"`). When a page has a sign-in form beside
a sign-up form, as Hacker News does, it fills only the one form that holds a single password box and
whose own buttons say sign in or log in and never sign up, create, register or join; it touches no box
outside that form, and if two forms qualify it fills nothing. These are guesses from the page's own
words, so a page that labels a sign-up button "Log in" and marks nothing as a new password could
still fool it; the tests in `test/e2e/browser.test.js` cover the cases above. It also refuses forms that send with GET (the password would land in the address
bar and history), and forms that send anywhere but https (plain http only on your own machine).

**Another password manager's pop-up.** While an agent holds a grant for a tab, the extension hides
the inline menus of common password managers and any extension frame drawn into the page, so the
agent can't click one into filling something you didn't approve. They come back when the session
ends.

**A web page, or another program, talking to the broker as if it were the extension.** The broker's
extension port listens on 127.0.0.1 only and refuses connections whose Origin isn't a browser
extension. Origin can be forged by a local program, so it isn't the real check: pairing is. The
extension holds a non-extractable key; pairing shows a six-digit code computed from both public
keys in the extension's options page and in the Touch ID prompt, and you approve only if they match.
Pairing prompts are rate-limited to one every 30 seconds, and a key whose pairing was denied or
went unanswered isn't asked about again while the broker runs (it remembers the last thousand such
keys), so a program that keeps connecting with the same key can't keep putting prompts in front of you. A new key still gets a prompt every 30
seconds at most. After pairing, every command to the
extension is sealed: ECDH P-256 with both the broker's long-term key and a fresh key per message,
HKDF-SHA256, AES-256-GCM, with a 30-second expiry and a one-time id, so a captured command can't be
replayed. The extension pins the broker's key and won't follow a different broker until you choose
Forget pairing.

**Standing access.** A grant belongs to one session, covers only the logins you picked, and lasts
30 minutes by default (8 hours at most). Sessions opened by the MCP server end when the agent
disconnects; `end_task` ends them at once. Session tokens are stored only as hashes and compared in
constant time. One approval request per session can be pending, and at most three across the broker,
so an agent can't flood you with prompts.

**Quiet edits to the record.** The audit log is hash-chained JSON lines. `touchfill audit --verify`
catches an edited, removed or reordered line. The log refuses fields named like secrets (password,
token, code and so on).

**Secrets at rest.** touchfill never writes a password or code to disk. It asks your password
manager for one to fill only after you approve and only when the agent asks to fill, seals it for
the extension and drops it. Searching is different for two managers: Proton Pass's and Bitwarden's
command-line tools return whole items, passwords included, so those passwords pass through the
broker's memory during a search, before you approve. The adapters keep titles, usernames and
websites and drop the rest straight away (`src/adapters/proton.js`, `src/adapters/bitwarden.js`),
and tests in `test/unit/adapters.test.js` check that no password survives into search results. Search results kept for speed (`proton-index.json`) hold titles, usernames and websites only.

**The Proton Pass agent's token.** Proton ends an agent's session after two hours, so the broker
keeps a way to log back in: `touchfill setup proton` puts the agent's token in the Mac's login
keychain, or in a file only you can read (`tokenFile`, refused if other users can read it). The
broker reads it only to log in, hands it to `pass-cli` in the environment, never as an argument,
and takes it out of any error it reports. It logs in and out only in its own session folder, never
your personal `pass-cli` session, and a config that would do otherwise is refused. Tests in
`test/unit/proton-session.test.js` plant a canary token and check it appears in no argument list,
error, log or file but the one meant to hold it. The same file checks the logging back in: reads that
fail together cause one login, a read that fails after it only retries, errors that aren't an ended
session (a missing vault, a 503, a timeout) cause none, and a session Proton keeps refusing is
tried once and then reported.

## Not defended

**Malware, or an agent with a shell, running as you.** Anything that runs as your user account can
read what you can: your password manager's CLI session, the broker's private key in `~/.touchfill/`,
the browser's profile and the extension's storage. touchfill keeps the password out of the paths an
agent normally uses; it doesn't contain a program that sets out to steal it. If you want that
boundary, run the agent as a separate operating-system user or in a container or VM, and keep the
broker and browser in your own account. The agent then reaches the broker only through its socket.

**An agent with full DevTools control of your browser.** The Chrome DevTools Protocol can attach to
extension service workers and to the isolated world the fill code runs in, and it can read a field
while it holds the password. On a normal sign-in that's the moment between the fill and the page
moving on; if the page doesn't move on, touchfill clears the fields after ten seconds. The checks
shorten that window; they can't close it against an agent that's watching for it. Agents that work from screenshots or
accessibility snapshots fit this design; an agent with raw DevTools access to the same browser
profile is effectively you.

**A malicious site you approved.** The site you sign in to gets the password, as it would if you
typed it. touchfill only checks that the page matches a site saved with the login (the same host or
one of its subdomains, over https, on the saved port). It can't tell you whether that site is
trustworthy.

**A compromised password manager CLI or browser.** touchfill trusts them.

**Memory.** The password exists for a short time as a JavaScript string in the broker and the
extension. JavaScript can't zero memory on demand, so a memory dump at the wrong moment could
contain it.

**You approving the wrong thing.** The prompt shows the site, the login and the agent's own reason.
If an agent lies convincingly and you approve, it gets to use that login on that site for the life of
the grant, which is why grants are short and scoped to one site's logins.

## Known gaps

- Sign-in forms inside frames aren't filled; top-level pages only.
- No passkeys or WebAuthn.
- No approval prompt on Linux yet (so Linux refuses everything).
- Windows Hello support is experimental and hasn't been exercised with a real device by the author.
- The list of password-manager pop-ups the extension hides while an agent holds a grant is a list; a new design can slip past.
