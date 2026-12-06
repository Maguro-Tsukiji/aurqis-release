# Third-Party Notices and Trademark Attributions

AURQIS incorporates or interfaces with third-party open-source components and external tools.

## Open-Source Components

### Chromium Embedded Framework (CEF) & Chromium
- **Files**: `apps/desktop/vendor/cef-150.0.25-windows-headers.tar.gz`, `apps/desktop/src-tauri/underlay-macos/title-sdk/title-v1.tar.gz` (optional native browser pane integration)
- **License**: BSD-3-Clause (CEF and Chromium). Full license texts are included inside `cef-150.0.25-windows-headers.tar.gz` (`LICENSE.txt`, `CHROMIUM-LICENSE.txt`).

### Other Runtime Dependencies
- Node.js / npm packages listed in `pnpm-lock.yaml` (including React, Vite, xterm.js, DOMPurify, marked, etc.) are licensed under their respective open-source licenses.
- Rust crates listed in `Cargo.lock` (including Tauri, Tokio, Serde, rustix, etc.) are licensed under their respective open-source licenses (primarily MIT / Apache-2.0).

## Third-Party Trademarks & Adapter Icons

The adapter icons under `adapters/*/icon.png` and product names referenced in adapters (such as Claude / Claude Code, OpenAI / Codex, Google / Gemini / Antigravity, OpenCode, GitHub, Tailscale) are trademarks or registered trademarks of their respective owners.

AURQIS is an independent open-source project and is not affiliated with, endorsed by, or sponsored by any of these trademark owners.
