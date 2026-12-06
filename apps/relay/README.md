# AURQIS dot-adapter relay (not deployed)

This Worker bridges a local AURQIS adapter to a connected ChatGPT Dot using MCP Events. It does not run an LLM or promise synchronous/immediate execution. Existing board subscriptions remain separate.

## Provisioning (operator action, not performed)

1. Create a dedicated Cloudflare D1 database; add a `[[d1_databases]]` binding named `DOT_DB` to wrangler.toml using its real database ID. Apply `migrations/0001_dot.sql` to that database.
2. Configure distinct random Worker secrets `DOT_HOST_TOKEN` and `DOT_MCP_TOKEN`. Host token is only for AURQIS; MCP token is only for the Dot connection. Do not use an owner/board token or commit credentials. The Worker refuses operations when tokens are missing or equal. This is a single-owner instance, not a multi-tenant server.
3. Set `DOT_CALLBACK_HOSTS` to an explicit comma-separated list of the actual ChatGPT callback hostnames supplied during authorized subscription setup. HTTPS only, no wildcard, no redirects. Do not guess a callback domain. Without this list event subscriptions fail closed.
4. Deploy the Worker, connect its HTTPS `/mcp` endpoint as a remote MCP app with its separate bearer credential, refresh/discover the tools, and subscribe to `dot.request.created` using the host-generated `subscribe_to_events` action. A local stdio MCP server alone cannot wake a Dot. No deployment, app registration, credentials, callback registration, or subscription has been performed by this implementation.
5. Configure the local adapter URL and host token. Test an authorized real request end-to-end before calling this operational.

## Host HTTP

- `GET /health`: public liveness only, NOT authentication/readiness evidence.
- `GET /dot/status`: host-authenticated configuration status and capabilities (canEdit=true; plan, interrupt, resume and stream remain false).
- `POST /dot/requests`: `{requestId,sessionId,turnId,text,expiresAt,context?}`. IDs match `[A-Za-z0-9_.:-]{1,160}`. Stable requestId and an ISO expiresAt deadline are mandatory. Deadline is normalized to UTC before idempotency comparison. Expired requests are stored cancelled; claims atomically require an unexpired deadline. First insert 201, same canonical payload 200, changed payload for same ID 409. Body limit 100000 characters; text limit 50000.
- `GET /dot/requests/:requestId`: authoritative status and correlation fields; includes result `{text}` on completion/failure.
- `POST /dot/requests/:requestId/cancel`: pending-only cancellation, with a durable cancellation tombstone even if creation has not arrived yet. A later POST with that ID is stored cancelled (not dispatched). Claimed work is not interrupted (409). Never assume timeout cancelled work.

States: `pending -> claimed -> completed|failed`, or `pending -> cancelled`. A claimed request never expires/requeues automatically. A stopped/timed-out local adapter must preserve its requestId and reconcile rather than submit another request. No external-publication authority is granted by a relay request.

## Dot tools and event transport

`server/discover` and `initialize` advertise tools/events. `events/list` declares `dot.request.created`. `events/subscribe` accepts `{name,arguments:{},delivery:{mode:'webhook',url,secret},ttlMs?}`; returns `{id,refreshBefore,cursor:null,truncated:false}`. Subscribe performs a signed verification POST `{type:'verification',challenge}` and requires the same challenge in a 2xx JSON response before storing. `events/unsubscribe` uses matching name/arguments/delivery URL.

Events are signed Standard Webhooks style: `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>`, `x-mcp-subscription-id`. Key is base64 decoded after `whsec_`; signing input is `id.timestamp.rawBody`. Payload `{eventId,name,timestamp,data:{requestId,sessionId,turnId,sequence},cursor:null}`. No request content is broadcast in wake payloads.

Dot must fetch `dot_get_recent_requests` after waking (payload can be missing), paginate with returned cursor/hasMore, inspect original context and current permissions, claim with a unique stable claimId, and proceed only when `acquired:true`. Repeated claims return acquired:false even with the same claimId. `dot_complete_request` requires that claimId and records only the final answer (10000 characters maximum). Identical repeated completion is safe; conflicting completion is rejected. Tool descriptions are not a substitute for standing user authorization.

An immediate best-effort callback is backed by a one-minute Cron recovery scan (wrangler trigger). Unexpired pending requests are redelivered with the same stable event ID; consumers must deduplicate and claim atomically. Recovery handles up to 100 oldest pending requests per run; this is a bounded single-owner workload, not a high-volume delivery queue. Expired pending requests become cancelled. Recovery stops after claim, cancellation or expiry; completed/claimed work is never re-executed. No guarantee of immediate or eventual execution is made: subscription expiry, worker downtime and callback rejection can still prevent processing before the deadline. Enable the Cron trigger when deploying; local tests only invoke it manually. Claimed-result-unknown requires operator reconciliation, never automatic re-execution.

## Verification

`node --test apps/relay/test/dot.test.mjs` from repository root (Node 26 used; TS native stripping and node:sqlite). `pnpm --filter @aurqis2/relay typecheck`.
Tests use in-memory SQLite and no deployed services. Actual ChatGPT event delivery, connection onboarding and real D1 migration are not verified.

## Per-operation approval bridge

The host now advertises canEdit=true, but the relay is not a file/command executor.
The adapter's requested mode and permissionPolicy still constrain every operation.
No relay approval bypasses platform confirmations, sandbox restrictions or tool access.
Executing unrestricted commands is not enabled by this bridge.

- MCP dot_request_approval({requestId,claimId,approvalId,kind:"tool"|"other",summary,detail?})
  requires the current claim, unexpired request and no stop tombstone.
  approvalId is globally unique; retrying the identical operation is safe, changing it conflicts.
  summary is 1–500 characters; detail is at most 10000 characters.
- Host GET request and MCP dot_get_request include approvals, with
  {approvalId,kind,summary,detail,status:"pending"|"resolved",decision:"allow"|"deny"|null,by:"host"|"timeout"|"session_end"|null,message,...timestamps},
  plus stopRequested.
- Host POST /dot/requests/:id/approvals/:approvalId/respond accepts
  {decision:"allow"|"deny",message?}. Only DOT_HOST_TOKEN can resolve.
  Decisions are immutable; identical repeats succeed, conflicting decisions return 409.
- Pending approvals block completion atomically. Expiry and stop deny pending approvals.
  A stop cannot interrupt an already executing command; an earlier allow is never permission
  to continue after stop or expiry. Immediately reread request status, stopRequested,
  expiresAt, current policy and the exact operation's decision before executing.
- Approval resolutions wake the Dot through dot.request.created, using a distinct stable
  event ID containing the approval ID. The payload still carries correlation IDs only.
  Cron retries this decision wake while the same claim remains active and before expiry.
  Resume only the existing claim's approval wait, never claim/reexecute the whole request.
  Event-less wake recovery must inspect known outstanding claimed request IDs as well as
  the new-request cursor; decisions do not advance the request sequence.
  Persist the claim ID and exact operation execution/result state before acting so duplicate
  wakes cannot execute an approved operation twice. Result-unknown operations require reconciliation.

Recovery is bounded to 100 oldest pending requests and 100 approval decisions per Cron run,
delivered serially, each callback timeout 10 seconds. A backlog beyond these bounds can
starve newer retries until older requests expire/resolve. This MVP must not be treated as
a high-volume guaranteed-delivery queue; fair outbox scheduling is required for that use.

### Approval deadlines

Each approval includes expiresAt. Its immutable deadline is the earlier of request.expiresAt and createdAt + context.approvalTimeoutSec seconds (integer 1..1800, default 1800). Repeating the same approval request does not extend this deadline. Host responses atomically require both request and individual approval deadlines to remain valid; an expired pending approval resolves to deny/by timeout on reads, response attempts and recovery scans. This initial undeployed schema includes dot_approvals.expires_at in migration 0001; no existing production database was modified.

Individual approval timeout denials also trigger the same stable approval-continuation wake via Cron while the request remains claimed, unexpired and not stopped. Full request expiry or stop does not reopen execution.
