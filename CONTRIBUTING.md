# Contributing to AURQIS

Thank you for your interest in contributing to AURQIS!

## Prerequisites

- **Node.js**: 22+
- **pnpm**: 9.x (`pnpm@9.15.0`)
- **Rust**: stable toolchain (`cargo`, `rustc`)
- **Platform dependencies for Tauri 2**:
  - **macOS**: Xcode Command Line Tools
  - **Windows**: Visual Studio C++ Build Tools (MSVC) & WebView2 Runtime
  - **Linux (Ubuntu/Debian)**: `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `build-essential`, `libxdo-dev`, `libssl-dev`

## Setup & Local Verification

```sh
pnpm install
pnpm run typecheck
pnpm test
pnpm --filter @aurqis2/desktop --filter @aurqis2/mobile run build
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

To launch the desktop app in development mode without the optional prebuilt browser-underlay archive:

```sh
pnpm --filter @aurqis2/desktop run tauri dev -- --no-underlay
```

## Development Workflow

AURQIS follows Trunk-Based Development on `main`. See [docs/development-workflow.md](docs/development-workflow.md) for branch lifetime, commit granularity, and verification guidelines.

### Pull Request Checklist

1. Create a short-lived topic branch from `main`.
2. Keep commits focused on a single logical change.
3. Ensure `pnpm run typecheck`, `pnpm test`, and (when changing Rust code) `cargo check` / `cargo test` pass locally.
4. Never commit secrets, personal paths, local `.env` / `.dev.vars` files, or generated files under `apps/desktop/src-tauri/gen/`.
5. Document user-facing or protocol changes where appropriate (`README.md`, `docs/`).

## License

By contributing to AURQIS, you agree that your contributions will be licensed under the [MIT License](LICENSE).
