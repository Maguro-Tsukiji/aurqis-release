#!/bin/bash
# AURQIS2 on macOS: install dependencies, verify the frontend
# and Rust builds, then launch the dev app. Everything is also
# logged to build-mac.log next to this script.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"
LOG="$PWD/build-mac.log"
echo "" >> "$LOG"
echo "===== AURQIS2 mac build: $(date) =====" >> "$LOG"

run() {
  echo ""
  echo "### $*"
  "$@" 2>&1 | tee -a "$LOG"
  return "${PIPESTATUS[0]}"
}
fail() {
  echo ""
  echo "FAILED_AT: $1"
  echo "FAILED_AT: $1" >> "$LOG"
  echo "log: $LOG"
  exit 1
}

echo "--- versions ---"
run node -v
run cargo --version
run rustc --version
run python3 --version

# This Node install has no corepack, so pnpm (pinned by the
# repo's packageManager field) is bootstrapped through npm.
if ! command -v pnpm >/dev/null 2>&1; then
  run npm install -g pnpm@9.15.0 || fail "pnpm bootstrap"
fi
run pnpm -v

run pnpm install || fail "pnpm install"
run pnpm --filter @aurqis2/desktop run build || fail "frontend build"
mac_config=()
# The native ZIP is supplied locally; the ordinary checkout still starts without it.
mac_archive="$PWD/apps/desktop/vendor/aurqis-underlay-macos-arm64-1.0.0.zip"
if [[ "$(uname -m)" == arm64 && ( -f "$mac_archive" || -n "${AURQIS_MAC_UNDERLAY_ZIP:-}" ) ]]; then
  mac_target="${MACOSX_DEPLOYMENT_TARGET:-$(sw_vers -productVersion)}"
  if (( ${mac_target%%.*} >= 14 )); then
    export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"
    mac_config=(--config src-tauri/tauri.underlay-macos.conf.json)
    run cargo check --features mac-underlay || fail "macOS 14+ underlay build"
  fi
fi
if (( ${#mac_config[@]} == 0 )); then
  run cargo check || fail "cargo check"
fi

echo ""
echo "### builds OK - launching the app (tauri dev). Close the app window or press Ctrl+C here to stop."
echo "BUILDS_OK launching tauri dev" >> "$LOG"
pnpm --filter @aurqis2/desktop run tauri dev "${mac_config[@]}" 2>&1 | tee -a "$LOG"
