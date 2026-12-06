import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { planTauriInvocation } from "../scripts/tauri-cli.mjs";

const DESKTOP = "/repo/apps/desktop";
const MAC_ZIP = path.join(DESKTOP, "vendor", "aurqis-underlay-macos-arm64-1.0.0.zip");
const WIN_ZIP = path.join(DESKTOP, "vendor", "aurqis-underlay-windows-x64-1.0.0.zip");

test("planTauriInvocation auto-enables macOS browser underlay for plain dev/build when ZIP exists", () => {
  const plan = planTauriInvocation(["dev"], {
    platform: "darwin",
    arch: "arm64",
    darwinMajor: 24,
    env: {},
    desktopDir: DESKTOP,
    exists: (p) => p === MAC_ZIP,
    hasPnpm: () => true,
  });
  assert.deepEqual(plan.args, [
    "dev",
    "--config",
    "src-tauri/tauri.macos.conf.json",
    "--config",
    "src-tauri/tauri.underlay-macos.conf.json",
  ]);
  assert.deepEqual(plan.envPatch, { MACOSX_DEPLOYMENT_TARGET: "14.0" });
  assert.equal(plan.stageKind, "macos");
});

test("planTauriInvocation auto-enables Windows browser underlay for plain dev/build when ZIP exists", () => {
  const plan = planTauriInvocation(["dev"], {
    platform: "win32",
    arch: "x64",
    env: {},
    desktopDir: DESKTOP,
    exists: (p) => p === WIN_ZIP,
    hasPnpm: () => true,
  });
  assert.deepEqual(plan.args, [
    "dev",
    "--config",
    "src-tauri/tauri.underlay-windows.conf.json",
  ]);
  assert.deepEqual(plan.envPatch, {});
  assert.equal(plan.stageKind, "windows");
});

test("planTauriInvocation skips underlay gracefully when ZIP is absent or Linux is targeted", () => {
  const noZip = planTauriInvocation(["dev"], {
    platform: "darwin",
    arch: "arm64",
    darwinMajor: 24,
    env: {},
    desktopDir: DESKTOP,
    exists: () => false,
    hasPnpm: () => true,
  });
  assert.deepEqual(noZip.args, ["dev"]);
  assert.deepEqual(noZip.envPatch, {});
  assert.equal(noZip.stageKind, null);

  const linux = planTauriInvocation(["build"], {
    platform: "linux",
    arch: "x64",
    env: {},
    desktopDir: DESKTOP,
    exists: () => true,
    hasPnpm: () => true,
  });
  assert.deepEqual(linux.args, ["build"]);
  assert.equal(linux.stageKind, null);
});

test("planTauriInvocation avoids duplicating explicit underlay configs and preserves user overrides", () => {
  const release = planTauriInvocation(
    [
      "build",
      "--target",
      "aarch64-apple-darwin",
      "--config",
      "src-tauri/tauri.release.conf.json",
      "--config",
      "src-tauri/tauri.macos.conf.json",
      "--config",
      "src-tauri/tauri.underlay-macos.conf.json",
    ],
    {
      platform: "darwin",
      arch: "arm64",
      darwinMajor: 24,
      env: {},
      desktopDir: DESKTOP,
      exists: (p) => p === MAC_ZIP,
      hasPnpm: () => true,
    },
  );
  assert.deepEqual(release.args, [
    "build",
    "--target",
    "aarch64-apple-darwin",
    "--config",
    "src-tauri/tauri.release.conf.json",
    "--config",
    "src-tauri/tauri.macos.conf.json",
    "--config",
    "src-tauri/tauri.underlay-macos.conf.json",
  ]);

  const customOverride = planTauriInvocation(
    ["dev", "--config", '{"app":{"windows":[{"title":"Test"}]}}'],
    {
      platform: "win32",
      arch: "x64",
      env: {},
      desktopDir: DESKTOP,
      exists: (p) => p === WIN_ZIP,
      hasPnpm: () => true,
    },
  );
  assert.deepEqual(customOverride.args, [
    "dev",
    "--config",
    "src-tauri/tauri.underlay-windows.conf.json",
    "--config",
    '{"app":{"windows":[{"title":"Test"}]}}',
  ]);
});

test("planTauriInvocation supports --no-underlay, non-build subcommands, and npm fallback when pnpm is absent", () => {
  const optedOut = planTauriInvocation(["dev", "--no-underlay"], {
    platform: "darwin",
    arch: "arm64",
    darwinMajor: 24,
    env: {},
    desktopDir: DESKTOP,
    exists: () => true,
    hasPnpm: () => true,
  });
  assert.deepEqual(optedOut.args, ["dev"]);
  assert.equal(optedOut.stageKind, null);

  const info = planTauriInvocation(["info"], {
    platform: "darwin",
    arch: "arm64",
    darwinMajor: 24,
    env: {},
    desktopDir: DESKTOP,
    exists: () => true,
    hasPnpm: () => false,
  });
  assert.deepEqual(info.args, ["info"]);

  const npmOnly = planTauriInvocation(["dev"], {
    platform: "win32",
    arch: "x64",
    env: {},
    desktopDir: DESKTOP,
    exists: (p) => p === WIN_ZIP,
    hasPnpm: () => false,
  });
  assert.deepEqual(npmOnly.args, [
    "dev",
    "--config",
    "src-tauri/tauri.underlay-windows.conf.json",
    "--config",
    '{"build":{"beforeDevCommand":"npm run dev"}}',
  ]);
});
