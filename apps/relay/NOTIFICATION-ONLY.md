# Notification-only Worker (not deployed)

Alternative to the original D1 relay. `src/notification-only.ts` stores **one active MCP Events subscription plus bounded OAuth authorization metadata** per owner/source PC in Durable Object storage. Subscription fields are callback URL, signing secret, subscription ID and expiry; OAuth fields are described below. It stores no request body, result, claim, approval, event history or queue. D1 is not required; a Durable Object binding is still required. The PC owns durable request/claim/result storage, the notification outbox and retry policy.

Nothing here has been deployed, credential-provisioned or connected to a real Dot. Use the separate `wrangler.notification-only.toml` only after authorized configuration/deployment. Existing relay configuration and code remain unchanged.

## Fixed identity and authentication

Set `DOT_SOURCE_DEVICE_ID` to the registered local adapter identity; `DOT_HOST_TOKEN` authenticates that one device. A different payload device is rejected, not routed. `DOT_MCP_TOKEN` is distinct and is now the owner login key for OAuth consent; only issued OAuth access tokens authenticate `/mcp`. Configure `DOT_CALLBACK_HOSTS` to the exact actual HTTPS callback host supplied during authorized subscription setup. No wildcards, redirects or private-network callbacks. Do not copy existing account credentials.

The worker does NOT verify an execution environment ID or grant local computer access. On wake, the Dot resolves sourceDeviceId against the owner's verified private mapping, selects that registered computer, rereads local identity, and claims locally. Never select a computer or execute commands solely from external event fields. Unknown/mismatched/offline devices fail closed; no fallback to another PC.

## MCP and subscription lifecycle

`POST /mcp`: initialize, server/discover, ping, tools/list (read-only dot_notification_status only), events/list, events/subscribe, events/unsubscribe. Event `dot.local.request.created` uses no filter arguments. Standard Webhooks challenge verification and HMAC signatures match the original relay protocol.

Only one active callback is supported per source device. A different callback conflicts until the existing subscription is removed or expires. Refresh with the same callback updates its secret/expiry only after successful verification. Subscription operations and delivery are serialized in one Durable Object; after unsubscribe completes, subsequent deliveries cannot use that subscription. Already delivered wakes cannot be recalled. Restart retains the subscription. This is not a stateless Worker and not a multi-owner service.

## Local outbox interface

Host-authenticated `POST /notify` accepts exactly:

```json
{"sourceDeviceId":"device-1","requestId":"request-1","eventId":"event-1","timestamp":"2026-11-18T03:00:00.000Z","expiresAt":"2026-11-18T03:30:00.000Z"}
```

IDs match `[A-Za-z0-9_.:-]{1,160}`. Timestamp and expiry must be ISO timestamps; expired requests return 410. Unknown fields, including text/prompt/path, are rejected. The worker emits `{eventId,name,timestamp,data:{sourceDeviceId,requestId,expiresAt},cursor:null}` only. Stable `eventId` comes from the PC's durable outbox and must remain unchanged for retry. Repeated delivery with the same event ID is intentional; consumers must deduplicate and atomically claim locally. The Worker cannot enforce local request truth or deduplication.

- HTTP 200 `{status:"delivered",attempted:1,delivered:1,eventId}` means the callback returned 2xx, NOT that the Dot woke, read, claimed or finished.
- HTTP 503 `no_subscriber` means no active subscription; `delivery_failed` means callback acceptance was not confirmed. Keep the original outbox event and retry with the same ID under a bounded policy before expiry. A timeout may have delivered already; never execute twice based on retry.
- HTTP 400/401/403/410 is validation/authentication/device/expiry failure, not a reason to create a new event ID. Report/reconcile instead.
- `/health` proves liveness only.

The Worker has no Cron and cannot reconstruct/retry notifications while the PC is offline. Local outbox state must survive restart and reconcile claims/completion. The notification does not carry task contents; those are read over the user's existing connected-computer tools, not this MCP. Actual event-triggered computer selection and readback remain end-to-end tests to perform after setup.

## Offline verification

`node --experimental-strip-types --test apps/relay/test/notification-only.test.mjs`

`pnpm --filter @aurqis2/relay typecheck`

Tests mock Durable Object storage and callback transport. They are not a Cloudflare deployment or live ChatGPT event test.

## OAuth authorization-code + PKCE (prepared; live connection unverified)

`/mcp` now accepts OAuth access tokens only. The existing `DOT_MCP_TOKEN` is the **owner login key**, entered by the owner in the HTTPS `/authorize` password form. It is not a client secret, cannot be used directly as an MCP bearer token, and must never be put in chat, URLs, screenshots or logs. `/notify` keeps the existing `DOT_HOST_TOKEN` bearer authentication unchanged.

Set `DOT_OAUTH_ISSUER` to the exact public HTTPS **origin** (no trailing slash or path). Set `DOT_OAUTH_CLIENT_ID=aurqis2-dot-chatgpt` or another explicitly configured public client ID. The plugin uses `tokenEndpointAuthMethod: none` and scope `dot.notifications`; no client secret or dynamic client registration is needed. Redirect allowlist is deliberately only `https://chatgpt.com/connector_platform_oauth_redirect` with exact matching; no wildcards, arbitrary URLs or localhost. Metadata declares issuer-identification support and every authorization response includes the exact issuer as `iss`.

Discovery:
- `GET /.well-known/oauth-protected-resource/mcp` (also the root protected-resource path).
- `GET /.well-known/oauth-authorization-server`.
- Unauthenticated MCP returns `401` and a `WWW-Authenticate` resource metadata pointer.

The owner must explicitly click Allow on the consent page. The page identifies the source PC and states that this grants notification metadata subscription only, not file editing or command execution. Authorization requests bind client, redirect, resource (`issuer/mcp`), scope and S256 PKCE challenge. Browser intents expire after 10 minutes and are protected by Secure HttpOnly SameSite cookie, CSRF nonce and Origin checks. Codes expire after 2 minutes and are consumed atomically once. Responses use no-store and restrictive CSP; request bodies are bounded while streaming. The consent HTML uses `Referrer-Policy: strict-origin` so browser POSTs retain their Origin without forwarding authorization query parameters. Other responses, including redirects, keep `no-referrer`. Origin must still exactly match the issuer; missing or `null` Origin is not accepted. Consent failures return fixed diagnostic `reason` labels and restart guidance, never submitted secrets or header values. After a consent-page policy update, restart authorization from ChatGPT instead of resubmitting an old page.

Access tokens expire after 10 minutes. Refresh grants have an absolute 30-day lifetime, rotate on every use, and are bound to the same client/resource/source. Refresh tokens contain an authenticated generation plus random secret; DO storage keeps only current token hashes and generation, not a growing replay list. A correctly signed reused old generation revokes the family; random/forged tokens do not. Refresh rotation invalidates the preceding access token. Lost refresh responses require reconnection rather than replay loops. `/revoke` revokes the matching family; revoked or expired authorization also suppresses its event subscription. Changing owner key, source identity, issuer or client ID invalidates existing grants.

The Durable Object now stores OAuth authorization metadata and hashed credentials in addition to subscription metadata. It still stores no task bodies/results/claims/approval state. Storage is bounded to 4 active grant families and 16 short-lived intents/codes, pruned on access; expired data is removed on the next mutation. Auth endpoints have single-owner rate limits. Global login throttling may temporarily block the owner during repeated invalid attempts (5-minute window); public abuse of the token endpoint can also block refresh with HTTP 429. This rate cap is a single-owner small-scale defense, not complete denial-of-service protection. Do not enable raw request/query logging at the Worker, edge proxy or analytics layer: authorization URLs necessarily contain OAuth code/state/challenge, though never the owner key.

`dot_notification_status` is a harmless authenticated tool returning only service, sourceDeviceId, subscriptionActive and expiry. It exposes no callback URL, signing secret or task data. This lets connection setup verify OAuth without performing a task.

Additional offline tests: `node --experimental-strip-types --test apps/relay/test/oauth.test.mjs apps/relay/test/notification-only.test.mjs`.

Implementation references: https://developers.openai.com/plugins/build/auth and the MCP authorization specification. Real owner login, callback, token refresh and event-triggered PC access must still be checked after authorized deployment.

Consent uses a per-response CSP-nonce script and same-origin-only fetch with an additional CSRF header, retaining exact Origin and cookie checks. No CORS permission is added. A successful fetch receives the validated callback as no-store JSON, then the script verifies its fixed origin/path before navigating. Opaque-origin contexts still fail closed. On failure the page shows a fixed diagnostic and asks to restart from ChatGPT; it does not automatically retry. The password field is cleared and submit buttons disabled after one attempt. Native non-JavaScript submissions retain the same strict checks.
