# Antigravity adapter (adapters/antigravity)

Connects Google Antigravity (`agy`, the Antigravity CLI) to AURQIS
through its ACP server (`agy acp`, Agent Client Protocol over stdio).
One ACP process per AURQIS session, spawned in the session's cwd.
Implemented against the adapter protocol spec v1.4
(docs/aurqis2-adapter-protocol-v1.md). agy's own usage notes, written
by agy itself, live in the repo at `agy/agy-usage.txt`.

## Preconditions the host cannot see

- **Interactive-session sign-in.** agy keeps its Google sign-in in
  the user's interactive desktop session. Spawned from a
  non-interactive context (SSH, a service), `agy` reports
  "Authentication required" even when the user is signed in on the
  desktop. The adapter therefore works only while the AURQIS app
  itself runs in the interactive session (the normal launch route).
  Adapter conformance runs must also be driven from the interactive
  session (e.g. via a scheduled task), not over SSH.
- **agy binary.** Resolved by cli_locate.py:
  `%LOCALAPPDATA%\agy\bin\agy.exe`, then PATH. Override with
  `--cli` / `AURQIS2_ANTIGRAVITY_CLI`.
- **History and dispose.** agy stores conversations under
  `~/.gemini/antigravity-cli`; that store is what session/load
  (resume) reads. `session.dispose` is intentionally not
  implemented: the adapter's own state can be dropped, but agy's
  conversation history is the user's own CLI history (the same
  record their terminal use leaves) and is not deleted.

## Capability declarations (describe)

- canEdit true / canPlan false (ACP has a plan *mode*, mapped from
  read-only policies, but the plan-approval round trip via
  `approval.requested` kind=plan is not wired, so plan flow is not
  offered) / canInterrupt true (ACP `session/cancel`) /
  canResume true (ACP `session/load`, replayed history swallowed) /
  canStream true (`agent_message_chunk` → `message.delta`).
- runsLocally true, route "direct", authKind "cli-login".
- limits.execConfinement "none": agy runs commands with the user's
  own privileges; its sandbox is not enabled by this adapter.
- Models: base models from ACP configOptions (category "model"),
  efforts = the thought levels each base exposes, derived from the
  combined `availableModels` ids. Probed once at startup via a
  throwaway session/new (no turn, no quota) and cached in
  models-cache.json; a static fallback list covers probe failure.

## Policy mapping (permissionPolicy → ACP session mode)

| AURQIS policy | ACP mode | Notes |
|---|---|---|
| mode "read-only" | `plan` | Permission requests that still arrive are refused by the adapter itself (the policy is the refusal). |
| mode "edit", exec "on-request" | `default` | agy asks per its own permission settings (~/.gemini/antigravity-cli/settings.json); requests that reach the adapter become `approval.requested` (choices allow/deny → ACP allow_once / reject_once). Tools the user's settings already allow never surface — that layer is agy's, by design. |
| mode "edit", exec "allow" | `auto` | agy auto-approves edits and safe commands; irreversible actions still ask and bridge to the host as above. |

Model/effort selection maps to `session/set_config_option`
(configId "model" / "thought_level") and is validated against the
describe list first — invalid values are refused, never remapped
(spec §5). `session.started` reports the combined model id agy
itself uses (e.g. `gemini-4-neon-high`) with effortSource "applied".

## Event mapping (ACP → AURQIS)

- `agent_message_chunk` → `message.delta`; the turn's full text →
  `message.completed` at prompt return (local image references in
  the text become `attachments`, spec v1.4).
- `tool_call` / `tool_call_update` → `tool.activity`
  (requested / done / failed_or_denied; edit completions carry
  `changedFiles` from the call's locations).
- Prompt result `usage` → `usage` (thoughtTokens folded into
  outputTokens; cachedRead/WriteTokens → cacheRead/CreateTokens).
- stopReason: end_turn / max_tokens → `turn.completed`;
  cancelled → `turn.failed(interrupted)`; anything else →
  `turn.failed(unknown)`.
- `<memory-proposal>` blocks in a reply → `memory.proposed`, same
  convention as the other bundled adapters.
