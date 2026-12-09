# Security policy

touchfill exists to keep passwords away from AI agents, so a way around that is the most important
kind of bug it can have. Thank you for looking.

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**. Don't open a public issue for anything that could expose a secret or let
something approve without a person.

Useful things to include: what you did, what you expected, what happened, the operating system,
browser and password manager, and the smallest page or script that shows it. Please use test
credentials, never real ones.

I'll reply within a week, keep you posted while it's fixed, and credit you in the release notes
unless you'd rather not be named.

## What counts

In scope, roughly in order of how much it matters:

- Any way for a password or one-time code to reach the agent side: the MCP server's or command
  line's output, the agent socket, the broker's files or audit log, the page's address, title, text,
  fields or accessibility tree after a fill, or the browser console.
- Any way to get "approve" without the operating system's own prompt and a person answering it.
- Any way for a page, another extension or a local program to receive a fill meant for a different
  site, or to pair with the broker without the pairing prompt.
- Replaying or forging a sealed command to the extension.
- Editing or removing audit-log lines without `touchfill audit --verify` noticing.

Out of scope, because the [threat model](docs/threat-model.md) says touchfill doesn't defend
against them: malware or an agent with a shell running as the same user, an agent with full DevTools
control of the same browser profile, and a compromised password manager or browser. A report that
narrows one of those is still welcome.

## Supported versions

Only the latest release gets fixes.
