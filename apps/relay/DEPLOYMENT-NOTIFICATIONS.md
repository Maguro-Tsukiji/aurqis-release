# Notification-only deployment status

2026-11-18: deployed to the existing owner's Cloudflare account as a NEW service.

- Worker: `aurqis2-dot-notifications`
- Endpoint: `https://your-dot-notifications.workers.dev/mcp`
- Current version: `<worker-version-id>` (OAuth)
- Dedicated SQLite Durable Object: `DotNotificationSubscriptions`
- No D1, project content, task results, or request queue in this Worker.
- Distinct host/MCP credentials generated and provisioned as Worker secrets.
  Windows CurrentUser DPAPI encrypted local backup; no plaintext in repository.
- Before OAuth conversion, authenticated live `initialize`, `events/list`,
  `tools/list` succeeded. OAuth authenticated calls remain pending owner consent.
- Exact callback-host allowlist is `connectors.api.openai.com`, observed from
  the actual authenticated ChatGPT subscription request. A rejected subscribe reports only the
  hostname, never its URL path or secret, to assist exact allowlist configuration.
- Private plugin: `<your-plugin-id>`
- Plugin: https://chatgpt.com/plugins/<your-plugin-id>
- Release: `<your-plugin-release-id>` (0.2.0)

Plugin installation is not authentication. ChatGPT OAuth connection, event
subscription, production local binding/notifier startup and real wake-to-PC
round trip remain pending. No other service or subscription was changed.

Connection correction (2026-11-18): the actual ChatGPT web custom-MCP form
offers OAuth, no authentication, or mixed OAuth only. The package schema accepts
api_key but this does not supply a working key-entry flow in that UI. Do not
ask the owner to find an API-key field in the installed package's detail page.
OAuth conversion is deployed; public discovery succeeds and unauthenticated
MCP receives 401 with the protected-resource metadata challenge.
The actual web UI created a dedicated cloud connector named
`AURQIS2 Dot Notifications OAuth`. Its authorization request reached the Worker,
and initially the additional `ui_locales=ja-JP` parameter triggered strict
validation. Bounded locale hints are now accepted and ignored. After deployment,
the actual ChatGPT OAuth request successfully displayed the owner consent form.
The owner completed consent; the authenticated status tool succeeded.
`adapters/dot/show-mcp-connection-key.ps1` is only a local masked helper and
has not been executed by the assistant. No credential has been entered in ChatGPT.
Do not run this dialog through an assistant output-capturing command.

The owner reported invalid_request on the consent POST. The form-only referrer
policy is now strict-origin (Origin validation remains exact); fixed secret-free
reason codes distinguish Origin, cookie, CSRF and expired intent failures.
A fresh ChatGPT consent flow was opened and the owner later completed it.
Cloud connector: https://chatgpt.com/plugins/<your-connector-id>
The owner confirmed origin_null even on the new form. Consent now uses a
nonce-authorized same-origin fetch with additional CSRF header binding; null
Origin is still rejected. A real Chrome negative test with a synthetic auth
request and intentionally invalid key reached access_denied, proving Origin,
cookie and CSRF checks passed without issuing a grant. The synthetic tab was
closed, and a fresh real ChatGPT flow was handed to the owner and completed.
Subscription attempts initially returned a generic task-service error. A safe
temporary tail proved events/subscribe reached the Worker and revealed only the
rejected callback hostname. That exact hostname is now allowed. The temporary
RPC-method diagnostic and tail session were removed/stopped. Subscription retry
succeeded and authenticated status reports it active. The first test notification
returned webhookDelivered:false; its exact response was discarded by the older
notifier. It was not resent. Public health reproduced Cloudflare 403/1010 with
Python's default User-Agent, while honest AURQIS2-DotAdapter/1.0 returned 200.
The local notifier now identifies itself that way and exposes only safe failure
type/status diagnostics (runtime tests 9/9). A separate new nonce request is
sent once and returned webhookDelivered:true. Root received that exact event,
matched the saved subscription definition and registered PC identity, claimed the
request once, read its local nonce and completed/read back the matching result
at 2026-11-18T14:30:11Z. The earlier unknown event was not resent or processed.
OAuth and notification tests passed 26/26 and relay typecheck before deployment.
Actual event delivery and the dedicated nonce roundtrip are verified; ordinary
desktop UI requests and real project execution are not yet verified.
