# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in AURQIS, **please do not open a public GitHub issue**.

Instead, please report it privately using **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab).

Please include as much of the following information as possible:
- A clear description of the vulnerability and its potential impact
- Steps to reproduce or a proof of concept
- Affected components (e.g., desktop host, adapter, MCP server, Tailnet peer protocol, mobile PWA, or relay worker)
- Any suggested mitigations or patches

We will acknowledge your report as soon as possible and coordinate a fix before public disclosure.

## Security Model & Operational Notes

AURQIS orchestrates local AI coding agents and development tools on your machine. Please keep the following in mind when running or self-hosting:

- **Local execution & approvals**: External agent adapters can run local commands or edit files according to your configured approval policy and workspace boundaries. Review approval prompts and Git diffs before merging worktrees.
- **Credentials & tokens**: API keys, adapter credentials, peer tokens, and MCP tokens are stored locally in the application data directory (not inside project repositories). Never commit `.env`, `.dev.vars`, or credential files.
- **Remote & Tailnet access**: Plain `ws://` peer connections are restricted to loopback and Tailnet (`100.64.0.0/10`, `*.ts.net`); external hosts require `wss://`. When exposing relays or mobile frontends on your own domain, provision dedicated tokens and secrets per deployment.
- **Third-party adapters & browsers**: External CLI adapters and the optional embedded browser pane interact with external services and web content. Keep your OS, WebView runtime, and external agent CLIs up to date.
