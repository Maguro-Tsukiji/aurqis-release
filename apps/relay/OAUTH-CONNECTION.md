# Notification Worker OAuth connection

This service carries request identifiers and wake metadata, not project contents.
The local task database and existing connected-PC verification remain unchanged.

## Why OAuth

The portable MCP package schema accepts `api_key`, but the ChatGPT connection UI
does not expose an API-key input. The actual web form currently offers OAuth,
no authentication, and mixed OAuth. The previous instruction to paste a key into
the package details page was incorrect. Do not remove authentication as a workaround.

## Connection flow after the OAuth release is deployed

1. Open ChatGPT Plugins and the existing connection, if it provides Connect.
   A package installation is not itself a cloud MCP connection.
2. If a direct MCP connection is still missing, use Add > Add custom MCP server.
   Confirm that an existing direct connection is not already present first.
3. Use `https://your-dot-notifications.workers.dev/mcp` and OAuth.
   The registered public client ID is `aurqis2-dot-chatgpt`, with no client secret.
   The scope is `dot.notifications`.
4. The OAuth browser flow opens the notification Worker's own approval page.
   Verify the exact `your-dot-notifications.workers.dev` hostname.
   The owner enters the dedicated connection key there, not into chat or a URL.
   The local `show-mcp-connection-key.ps1` helper copies only that key.
5. The owner explicitly allows notification metadata access. Do not choose a
   password-manager save option unless requested. Clear the clipboard afterwards.
6. Verify authenticated `dot_notification_status`, event discovery and a dedicated
   test subscription. A successful login or callback receipt is not proof of a
   complete wake -> device identity check -> local request read round trip.

The actual callback hostname allowlist remains fail-closed until a legitimate
subscription request identifies it. Do not guess wildcard hosts. Only the exact
observed ChatGPT host is admitted. Do not disturb other apps or subscriptions.

## Verification boundaries

Do not report this flow as connected until the real host successfully completes
it. Unit tests use synthetic credentials. The assistant does not expose, print,
or copy the owner's key into the conversation. No public plugin submission or
publication is required for this private development workflow.

References: https://developers.openai.com/plugins/build/auth and
https://developers.openai.com/plugins/deploy/connect-chatgpt .
Portal API-key limitation: https://developers.openai.com/plugins/deploy/submission#authentication-limitations .
