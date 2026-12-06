# Which agents ship with AURQIS (distribution note, 2026-11-17)

AURQIS's product is the host + the adapter protocol, not any specific
agent. What an adapter may rely on decides whether it can ship:

## Ships with the product
Adapters that wrap tools **the user installs and logs into themselves**:

- `adapters/claude-code` — wraps the user's Claude Code CLI and their login.
- `adapters/codex` — wraps the user's Codex CLI and their login.

These work on anyone's machine because the credential is the user's own.

## Cloud agents: mailbox + the user's own poller
`adapters/muse-queue` connects AURQIS to muse, who exposes no API, CLI,
or MCP endpoint a PC can call. Instead the product owns a **mailbox**: a
queue directory on the user's machine. The adapter drops messages into
the queue; a **poller configured in the user's own Muse environment**
(a scheduled check in Muse) reads them over SSH, wakes muse, and writes
replies back into the queue.

- This uses only capabilities of the user's own Muse account, so any
  Muse user can set it up for their machine. It is a documented setup
  step, not a shipped credential or a private token.
- The host only offers the muse adapter when the poller's marker
  (`poller.json` in the queue directory) exists, so a machine without the
  setup never shows a dead agent. `AURQIS2_DISABLE_MUSE_BRIDGE=1`
  forces it off.
- Latency is the poll interval plus muse's response time (minutes, not
  seconds) — muse is a deliberation participant, not a fast hand.

## How cloud agents join later
When a server-side agent's provider offers something a user can bring
themselves — an **MCP server** (protocol route `mcp`) or a **public API**
keyed with the user's own credential — a thin adapter in that form can
replace the mailbox without any host change. That is what the adapter
protocol is for.
