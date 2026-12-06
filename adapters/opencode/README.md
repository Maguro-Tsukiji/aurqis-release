# OpenCode adapter (AURQIS)

Connects AURQIS to the OpenCode CLI through its ACP server
(`opencode acp`, Agent Client Protocol: JSON-RPC over stdio).
One ACP process per AURQIS session, spawned in the session's cwd.

This is a harness connection, not an agent core: OpenCode owns
the agent loop, tool execution, its permission rules
(opencode.json), session history and provider credentials. The
adapter translates between the AURQIS adapter protocol
(wire protocolVersion "1") and ACP, and bridges the permission
requests OpenCode cannot decide itself to the host's approval
cards (OpenCode's own deny rules fire first and never reach
the host).

Preconditions:
- `opencode` must be installed. Resolution order: --cli /
  AURQIS2_OPENCODE_CLI, then ~/.opencode/bin (the official
  installer's location), then PATH.
- Providers are connected on the OpenCode side
  (`opencode auth login`, or /connect in its TUI). The adapter
  declares no credentials and never sees an API key. OpenCode's
  built-in free models may work without any login.
- Model choice is per session: the host's model picker lists
  what the ACP session/new result reports (the `model` config
  option; the session-wide `effort` config option provides the
  thought levels), and requested model/effort/mode are applied
  with session/set_config_option. A read-only permission policy
  maps to OpenCode's plan mode, edit to build mode.

Not implemented / honest limits:
- No rate_limits reporting (provider quota is not exposed).
- Prompts are text-only in v1 (image blocks are not forwarded).
- session.dispose is not implemented; OpenCode's own session
  store remains the user's, same as their terminal use.
- Out-of-turn updates are dropped: turns end when the
  session/prompt response returns, and the adapter never sends
  a follow-up prompt of its own.
