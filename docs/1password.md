# touchfill with 1Password

If your logins are in 1Password and your agent is one 1Password supports, use 1Password's own
integration ([1Password for Agents](https://1password.com/press/2026/october/1password-for-agents-trust-layer-personal-ai-agents)).
This adapter is for the other cases: an agent 1Password doesn't support, or a setup that mixes
1Password with another password manager.

touchfill talks to 1Password through its command-line tool `op` (2.18 or later). The simplest route
is 1Password's desktop app integration (Settings > Developer > Integrate with 1Password CLI). With
it, `op` asks for 1Password's approval in addition to touchfill's. According to 1Password's
[documentation](https://developer.1password.com/docs/cli/app-integration-security), that approval
expires after ten minutes of inactivity or twelve hours overall. Point touchfill at a vault that
holds only the logins agents may use.

```json
{ "adapters": [ { "type": "1password", "vault": "Agents" } ] }
```

Or sign `op` in with a 1Password service account scoped to that vault. That replaces 1Password's
prompt, not touchfill's: a person at the computer still approves every login request. touchfill
reads the token from a command each time and hands it to `op` in the environment, never as an
argument:

```json
{ "adapters": [ { "type": "1password", "vault": "Agents",
    "tokenCommand": ["security", "find-generic-password", "-w", "-s", "touchfill-op"] } ] }
```

Search uses [`op item list`](https://developer.1password.com/docs/cli/reference/management-commands/item),
whose JSON gives each login's title, username (as `additional_information`) and websites but no
secrets, and a test checks that search never calls anything else. The password and code are read
with `op item get` only for an approved fill. `op` doesn't say in its list which logins hold a
one-time code, so the agent isn't told in advance, but an approved fill still types the code.

So far this adapter is tested against a stand-in for `op` built from 1Password's documented JSON,
not against a live 1Password account.
