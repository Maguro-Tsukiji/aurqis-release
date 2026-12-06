# muse adapter (local queue + tailnet HTTP bridge)

muse lives on the cloud side and exposes no API, CLI, or MCP endpoint a PC
can call. This adapter therefore uses a mailbox the product owns: a queue
directory on this machine, served to muse's tailnet client over an
authenticated local HTTP API (with the queue folders kept as the adapter's
durable spool).

```
%LOCALAPPDATA%\aurqis2\muse-queue\
    pending\          messages for muse (one JSON file per message)
    processing\       claimed by muse's poller (10-minute lease)
    done\             answered messages (durable archive)
    cancelled\        cancelled or timed-out messages (archive)
    replies\          muse's replies, named by message id
    adapter-api.json  HTTP API port, URLs, and bearer token (mode 0600)
    poller.json       marker: a muse-side poller is configured for this machine
```

- `session.send` / `session.resume` write a pending spool file (with the
  session's recent history for context) and wait for muse's reply, up to
  900s.
- Over the tailnet HTTP API (default port `18422`, overridable via
  `AURQIS_MUSE_API_PORT` or Settings), muse authenticates with the bearer
  token from `adapter-api.json` and uses:
  - `GET /v1/status` — queue counts (`pending`, `processing`)
  - `GET /v1/wait?after=<seq>&timeout=25` — long-poll for new or reclaimed messages
  - `GET /v1/messages?after=<seq>` — non-blocking catch-up fetch
  - `POST /v1/claim` `{id}` — claim a pending message (600s lease)
  - `POST /v1/reply` `{id, sessionId, text}` — post reply and archive spool item to `done\`
- If Tailscale is unavailable at startup, the HTTP API binds to `127.0.0.1`
  immediately and retries binding the tailnet IPv4 address every 60 seconds.
- Transitional fallback: if `doorbell.json` exists, new posts still ring the
  doorbell and a file-based poller can write `replies\<id>.json` directly.

Availability: the host offers this adapter **only** when `poller.json`
exists in the queue directory — i.e. only where a muse-side poller has
actually been set up. Any Muse user can set up the same arrangement with
their own Muse; it is a documented setup step, not a shipped credential. See
`docs/distribution-agents.md`.

Capabilities: `canEdit=false` (conversation, review, and relay only; no local
git worktree is provisioned), `canPlan=false`, `canInterrupt=true`,
`canResume=true`, `canStream=false`, `runsLocally=false`, route `relay`,
`execConfinement=none`. State (sessions, history, operation ledger, and event
log for replay) lives in `%LOCALAPPDATA%\aurqis2\adapters\muse\state.json`.
