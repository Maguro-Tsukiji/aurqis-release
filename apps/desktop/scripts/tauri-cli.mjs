import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OPTIONS_WITH_VALUE = new Set([
  "-c",
  "--config",
  "-t",
  "--target",
  "-r",
  "--runner",
  "-f",
  "--features",
  "-b",
  "--bundles",
  "--ci",
]);

function inspectArgs(rawArgs) {
  const args = [];
  let noUnderlay = false;
  for (const arg of rawArgs) {
    if (arg === "--no-underlay") {
      noUnderlay = true;
      continue;
    }
    args.push(arg);
  }

  let subcommand = null;
  let subcommandIndex = -1;
  let explicitTarget = null;
  const configValues = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;

    if (a.startsWith("--config=") || a.startsWith("-c=")) {
      configValues.push(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (a === "-c" || a === "--config") {
      if (i + 1 < args.length) {
        configValues.push(args[i + 1]);
        i++;
      }
      continue;
    }
    if (a.startsWith("--target=") || a.startsWith("-t=")) {
      explicitTarget = a.slice(a.indexOf("=") + 1);
      continue;
    }
    if (a === "-t" || a === "--target") {
      if (i + 1 < args.length) {
        explicitTarget = args[i + 1];
        i++;
      }
      continue;
    }
    if (OPTIONS_WITH_VALUE.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-") && subcommand === null) {
      subcommand = a;
      subcommandIndex = i;
    }
  }

  return { args, noUnderlay, subcommand, subcommandIndex, explicitTarget, configValues };
}

export function defaultHasPnpm(env = process.env, platform = process.platform) {
  const pathVal = env.PATH || env.Path || "";
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const candidates =
    platform === "win32" ? ["pnpm.cmd", "pnpm.exe", "pnpm.bat", "pnpm"] : ["pnpm"];
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      try {
        if (platform === "win32") {
          if (fs.existsSync(full)) return true;
        } else {
          fs.accessSync(full, fs.constants.X_OK);
          return true;
        }
      } catch {
        // continue searching PATH
      }
    }
  }
  return false;
}

export function planTauriInvocation(rawArgs, options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const darwinMajor =
    options.darwinMajor ??
    (platform === "darwin" ? Number(os.release().split(".")[0]) || 0 : 0);
  const envInput = options.env ?? process.env;
  const exists = options.exists ?? ((p) => fs.existsSync(p));
  const hasPnpm = options.hasPnpm ?? (() => defaultHasPnpm(envInput, platform));
  const desktopDir =
    options.desktopDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const parsed = inspectArgs(rawArgs);
  const isDevOrBuild = parsed.subcommand === "dev" || parsed.subcommand === "build";
  const envPatch = {};
  const injectedConfigs = [];
  let stageKind = null;
  let stageArchive = null;

  const underlayDisabled =
    parsed.noUnderlay ||
    envInput.AURQIS_UNDERLAY === "0" ||
    envInput.AURQIS_UNDERLAY === "false";

  if (isDevOrBuild && !underlayDisabled) {
    const joinedConfigs = parsed.configValues.join("\n");

    if (
      platform === "darwin" &&
      arch === "arm64" &&
      darwinMajor >= 23 &&
      (!parsed.explicitTarget || parsed.explicitTarget === "aarch64-apple-darwin")
    ) {
      const archive =
        envInput.AURQIS_MAC_UNDERLAY_ZIP ||
        path.join(desktopDir, "vendor", "aurqis-underlay-macos-arm64-1.0.0.zip");
      if (exists(archive)) {
        if (!envInput.MACOSX_DEPLOYMENT_TARGET) {
          envPatch.MACOSX_DEPLOYMENT_TARGET = "14.0";
        }
        if (!joinedConfigs.includes("tauri.underlay-macos.conf.json")) {
          if (!joinedConfigs.includes("tauri.macos.conf.json")) {
            injectedConfigs.push("--config", "src-tauri/tauri.macos.conf.json");
          }
          injectedConfigs.push("--config", "src-tauri/tauri.underlay-macos.conf.json");
        }
        stageKind = "macos";
        stageArchive = archive;
      }
    } else if (
      platform === "win32" &&
      arch === "x64" &&
      (!parsed.explicitTarget || parsed.explicitTarget === "x86_64-pc-windows-msvc")
    ) {
      const archive =
        envInput.AURQIS_WINDOWS_UNDERLAY_ZIP ||
        path.join(desktopDir, "vendor", "aurqis-underlay-windows-x64-1.0.0.zip");
      if (exists(archive)) {
        if (!joinedConfigs.includes("tauri.underlay-windows.conf.json")) {
          injectedConfigs.push("--config", "src-tauri/tauri.underlay-windows.conf.json");
        }
        stageKind = "windows";
        stageArchive = archive;
      }
    }
  }

  if (isDevOrBuild) {
    const joinedConfigs = parsed.configValues.join("\n");
    const hasHookOverride =
      parsed.subcommand === "dev"
        ? joinedConfigs.includes("beforeDevCommand")
        : joinedConfigs.includes("beforeBuildCommand");
    if (!hasHookOverride && !hasPnpm()) {
      const hookKey = parsed.subcommand === "dev" ? "beforeDevCommand" : "beforeBuildCommand";
      const hookCmd = parsed.subcommand === "dev" ? "npm run dev" : "npm run build";
      injectedConfigs.push("--config", JSON.stringify({ build: { [hookKey]: hookCmd } }));
    }
  }

  let finalArgs = [...parsed.args];
  if (injectedConfigs.length > 0 && parsed.subcommandIndex >= 0) {
    finalArgs = [
      ...parsed.args.slice(0, parsed.subcommandIndex + 1),
      ...injectedConfigs,
      ...parsed.args.slice(parsed.subcommandIndex + 1),
    ];
  }

  return {
    args: finalArgs,
    envPatch,
    stageKind,
    stageArchive,
    subcommand: parsed.subcommand,
  };
}

function ensureCargoInPath(env, platform) {
  if (platform === "win32") return env;
  const home = env.HOME || os.homedir();
  const cargoBin = path.join(home, ".cargo", "bin");
  const curPath = env.PATH || "";
  const parts = curPath.split(path.delimiter);
  if (fs.existsSync(cargoBin) && !parts.includes(cargoBin)) {
    return { ...env, PATH: `${cargoBin}${path.delimiter}${curPath}` };
  }
  return env;
}

function ensureUnderlayStaged(desktopDir, plan, env) {
  const srcTauri = path.join(desktopDir, "src-tauri");
  if (plan.stageKind === "macos") {
    const config = JSON.parse(fs.readFileSync(path.join(srcTauri, "tauri.underlay-macos.conf.json"), "utf8"));
    const marker = path.join(srcTauri, config.bundle.macOS.files["Helpers/Sidecar.app"]);
    if (!fs.existsSync(marker)) {
      const res = spawnSync("python3", ["underlay-macos/stage.py"], {
        cwd: srcTauri,
        env,
        stdio: "inherit",
      });
      if (res.status !== 0) {
        process.exit(res.status ?? 1);
      }
    }
  } else if (plan.stageKind === "windows" && plan.stageArchive) {
    const marker = path.join(
      srcTauri,
      "target",
      "underlay-windows-1.0.0",
      "bundle",
      "underlay-windows",
      "index.html",
    );
    if (!fs.existsSync(marker)) {
      const res = spawnSync(
        process.execPath,
        ["underlay-windows/stage.mjs", plan.stageArchive],
        {
          cwd: srcTauri,
          env,
          stdio: "inherit",
        },
      );
      if (res.status !== 0) {
        process.exit(res.status ?? 1);
      }
    }
  }
}

function main() {
  const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const baseEnv = ensureCargoInPath(process.env, process.platform);
  const plan = planTauriInvocation(process.argv.slice(2), {
    desktopDir,
    env: baseEnv,
  });
  const env = { ...baseEnv, ...plan.envPatch };

  ensureUnderlayStaged(desktopDir, plan, env);

  const require = createRequire(path.join(desktopDir, "package.json"));
  const tauriCliEntry = require.resolve("@tauri-apps/cli/tauri.js");
  const child = spawn(process.execPath, [tauriCliEntry, ...plan.args], {
    cwd: desktopDir,
    env,
    stdio: "inherit",
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
