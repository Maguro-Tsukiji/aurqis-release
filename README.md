# AURQIS

**[Website](https://aurqis.dev/)** · **English** | [日本語](README.ja.md)

An open-source AI agent orchestrator built with Tauri 2, React, TypeScript, and Rust. Multiple coding agents connect over a unified **Agent Adapter Protocol**, while AURQIS coordinates planning, isolated worktree execution, diff review, approval gates, context-efficient delta delivery, and remote access.

![AURQIS Desktop UI — Multi-Agent Thread & Diff Review](docs/assets/aurqis-ui-preview.png)

## Key Features

- **Multi-Agent Shared Threads & Roles**: Assign `Conductor`, `Executor`, and `Reviewer` roles across adapters (Claude Code, Codex, Antigravity, OpenCode, API adapters) in a single shared thread.
- **Isolated Git Worktrees & Approval Gates**: Agents edit in isolated worktrees with automated test checks, inline diff review, one-click merge/discard, and PR creation.
- **Context-Efficient Delta Delivery**: Unread-only delta delivery, decision logs, and compact session handoffs cut repeated prompt overhead across multi-agent turns.
- **Usage & Quota Telemetry**: Track per-agent token consumption, cache hit rates, quota windows, and context delivery savings in real time.
- **Flexible Agent Hiring & Personas**: Add multiple instances of any adapter with role presets, model/effort overrides, approval policies, and custom personality (`soul`).
- **Remote Peers & Mobile PWA**: Connect machines over Tailnet and monitor, reply, or approve work from the companion mobile PWA (`apps/mobile`).

<details>
<summary><strong>More Screenshots</strong> (Usage & Context Efficiency · Dashboard · Agent Hire Modal)</summary>

#### Usage & Context Efficiency
![AURQIS Usage & Context Efficiency](docs/assets/aurqis-thread-usage-en.png)

#### Dashboard
![AURQIS Dashboard](docs/assets/aurqis-dashboard-en.png)

#### Hire Agent Modal
![AURQIS Hire Agent Modal](docs/assets/aurqis-hire-modal-en.png)

</details>

## Monorepo Layout

- `apps/desktop` — Tauri 2 + React + TypeScript desktop application
- `apps/mobile` — Companion mobile PWA for remote monitoring, replies, and approvals
- `apps/phone-relay` — WebSocket relay connecting Desktop and Mobile PWA (Cloudflare Worker + Durable Objects)
- `apps/relay` — Remote agent relay (Cloudflare Worker + D1 / MCP Events)
- `packages/protocol` — Shared TypeScript contracts for the Agent Adapter Protocol and relays
- `packages/ui` — Shared UI components and theme tokens
- `adapters/` — External CLI/runtime adapters (`claude-code`, `codex`, `opencode`, `antigravity`, `muse-queue`, `dot`, plus `decision/` notification gate adapters)
- `adapters-api/` — Direct API-key adapters (`gemini-api`, `openai-api`, `anthropic-api`)
- `docs/` — Agent Adapter Protocol specification, workflow guidelines, and public assets

## Requirements

- **Node.js**: 22+
- **pnpm**: 9.x (`pnpm@9.15.0`)
- **Rust**: stable toolchain
- **Tauri 2 OS dependencies**:
  - **macOS**: Xcode Command Line Tools
  - **Windows**: Visual Studio C++ Build Tools (MSVC) and WebView2 Runtime
  - **Linux (Ubuntu/Debian)**: `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `build-essential`, `libxdo-dev`, `libssl-dev`

## Running on a Server Without a Screen

Install AURQIS on the server, sign in to the agent CLIs there, and run:

```sh
aurqis2 serve                  # reachable over SSH only (default)
aurqis2 serve --bind tailnet   # reachable from your tailnet, including phones
aurqis2 pair                   # print a new connection code for the running server
```

Enter the printed address and code in **Settings > Sharing & Remote** on your own machine. On Linux this needs Xvfb (`sudo apt install xvfb`), Node.js and Python 3, but no desktop environment. The app and the server share their data, so run only one of them at a time.

To keep it running with systemd, save this as `~/.config/systemd/user/aurqis.service`, then run `systemctl --user enable --now aurqis` and `sudo loginctl enable-linger $USER`:

```ini
[Service]
ExecStart=/usr/bin/aurqis2 serve
KillMode=mixed
Restart=on-failure

[Install]
WantedBy=default.target
```

## Development

```sh
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
```

Run the desktop app in dev mode:

```sh
pnpm --filter @aurqis2/desktop run tauri dev
```

To run or build without the optional native built-in browser pane archive (`apps/desktop/vendor/aurqis-underlay-*.zip`), pass `--no-underlay` (automatically skipped when the archive is not present):

```sh
pnpm --filter @aurqis2/desktop run tauri dev -- --no-underlay
```

On macOS, you can also use `./build-mac.command` for a one-step build and launch.

## Self-Hosting

- To deploy the Mobile PWA (`apps/mobile`) to your own domain, update `[env.production]` in `apps/mobile/wrangler.toml` or deploy with `--env preview`.
- To customize the default pairing URL, set `VITE_MOBILE_WEB_URL` (see `apps/desktop/.env.example`), or configure it in-app under **Settings > Sharing & Remote**.
- To deploy the notification or remote relay Workers, follow each Worker's `wrangler*.toml` and README to configure your own Cloudflare account and secrets.

## Documentation

- [Agent Adapter Protocol v1 (JA)](docs/aurqis2-adapter-protocol-v1.md)
- [Bundled Agent Distribution Policy](docs/distribution-agents.md)
- [Development Workflow (JA)](docs/development-workflow.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)

## License

Released under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party components and trademark notices.
