import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { build } from "vite";

const archive = resolve(process.argv[2] ?? "../vendor/aurqis-underlay-windows-x64-1.0.0.zip");
if (!existsSync(archive)) throw new Error("Missing verified Windows module: " + archive);
const titleHeaders = resolve("../vendor/cef-150.0.25-windows-headers.tar.gz");
const digest = createHash("sha256").update(readFileSync(archive)).update(readFileSync(titleHeaders)).digest("hex");
const target = resolve("target/underlay-windows-1.0.0");
mkdirSync(target, { recursive: true });
const sdk = join(target, digest);
const REQUIRED_SDK_FILES = [
  "manifest.json",
  "include/CompositionHost.h",
  "lib/aurqis-underlay.lib",
  "lib/libcef.lib",
  "lib/WebView2LoaderStatic.lib",
  "runtime/libcef.dll",
  "runtime/resources.pak",
  "runtime/icudtl.dat",
];
function isSdkComplete(dir) {
  if (!existsSync(dir)) return false;
  if (!REQUIRED_SDK_FILES.every((file) => existsSync(join(dir, file)))) return false;
  const localesDir = join(dir, "runtime/locales");
  return existsSync(localesDir) && readdirSync(localesDir).some((name) => name.endsWith(".pak"));
}
if (!isSdkComplete(sdk)) {
  rmSync(sdk, { recursive: true, force: true });
  const stage = mkdtempSync(join(target, ".extract-"));
  try {
    execFileSync(process.platform === "win32" ? "tar.exe" : "tar", ["-xf", archive, "-C", stage]);
    const m = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8"));
    if (m.version !== "1.0.0" || m.hostProtocol !== 1 || m.architecture !== "x64" || m.toolset !== "MSVC 2022 /MD") {
      throw new Error("Unexpected Windows underlay manifest");
    }
    for (const file of REQUIRED_SDK_FILES.slice(1)) {
      if (!existsSync(join(stage, file))) throw new Error("Missing " + file);
    }
    if (!readdirSync(join(stage, "runtime/locales")).some(name => name.endsWith(".pak"))) throw new Error("Missing CEF locales");
    try { renameSync(stage, sdk); } catch (error) { if (!isSdkComplete(sdk)) throw error; }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
// The standalone v1 SDK exports libcef but omits its C API headers. These
// declarations are pinned to its exact experimental ABI (including cached SDKs).
const cef = JSON.parse(readFileSync(join(sdk, "manifest.json"), "utf8")).cefVersion;
if (cef !== "150.0.25+g326fdac+chromium-150.0.7871.290") throw new Error("Unexpected CEF ABI for page titles");
const headers = join(sdk, "title-headers");
const headersComplete = existsSync(headers) && readdirSync(headers).length > 0;
if (!headersComplete) {
  rmSync(headers, { recursive: true, force: true });
  const stage = mkdtempSync(join(sdk, ".headers-"));
  try {
    execFileSync(process.platform === "win32" ? "tar.exe" : "tar", ["-xf", titleHeaders, "-C", stage]);
    try { renameSync(stage, headers); } catch (error) { if (!existsSync(headers)) throw error; }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
const runtime = join(target, "bundle");
cpSync(join(sdk, "runtime"), runtime, { recursive: true });
const page = join(runtime, "underlay-windows");
mkdirSync(page, { recursive: true });
const result = await build({ root: resolve(".."), configFile: false, logLevel: "silent", publicDir: false,
  build: { write: false, lib: { entry: resolve("../src/underlay-windows/page.js"), name: "UnderlayFront", formats: ["iife"] } } });
const output = (Array.isArray(result) ? result[0] : result).output.find(item => item.type === "chunk");
writeFileSync(join(page, "page.js"), output.code);
cpSync(resolve("../src/underlay-windows/index.html"), join(page, "index.html"));
for (const name of readdirSync(sdk).filter(name => /^(CEF|WebView2)-/i.test(name))) {
  cpSync(join(sdk, name), join(page, name));
}
process.stdout.write(sdk);
