// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveCommand } from "./lib/resolve-pnpm.mjs";

const ALLOWED_MACOS_TARGETS = new Set(["aarch64-apple-darwin", "x86_64-apple-darwin"]);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isMacos = os.platform() === "darwin";
let tmpRoot = null;

process.on("exit", () => {
  if (tmpRoot) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function ensureTmpRoot() {
  if (!tmpRoot) {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "imgconvert-macos-smoke-"));
  }
  return tmpRoot;
}

const options = {
  allowNonMacos: false,
  buildDirect: false,
  buildMas: false,
  skipBenchmark: false,
  skipHeic: false,
  target: null,
  notarizeDmg: process.env.IMGCONVERT_MACOS_DMG ?? null,
  notaryProfile: process.env.IMGCONVERT_NOTARYTOOL_PROFILE ?? null,
};

for (const arg of process.argv.slice(2)) {
  if (arg === "--") {
    continue;
  } else if (arg === "--allow-non-macos") {
    options.allowNonMacos = true;
  } else if (arg === "--build-direct") {
    options.buildDirect = true;
  } else if (arg === "--build-mas") {
    options.buildMas = true;
  } else if (arg === "--skip-benchmark") {
    options.skipBenchmark = true;
  } else if (arg === "--skip-heic") {
    options.skipHeic = true;
  } else if (arg.startsWith("--target=")) {
    options.target = arg.slice("--target=".length).trim();
  } else if (arg.startsWith("--notarize-dmg=")) {
    options.notarizeDmg = arg.slice("--notarize-dmg=".length);
  } else if (arg.startsWith("--notary-profile=")) {
    options.notaryProfile = arg.slice("--notary-profile=".length);
  } else if (arg === "--help" || arg === "-h") {
    printHelp();
    process.exit(0);
  } else {
    fail(`unknown argument: ${arg}`);
  }
}

if (!isMacos && !options.allowNonMacos) {
  fail("macOS runtime smoke must run on macOS. Pass --allow-non-macos only for script preflight.");
}
if (options.target && !ALLOWED_MACOS_TARGETS.has(options.target)) {
  fail(
    `unsupported --target value: ${options.target} (expected aarch64-apple-darwin or x86_64-apple-darwin)`,
  );
}

run("pnpm", ["run", "release:macos:check"], "macOS release guardrails");
run("pnpm", ["run", "release:macos:store:check"], "macOS store guardrails", {
  IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1",
});

if (options.buildDirect) {
  requireMacos("--build-direct");
  buildAndPackageMacosDirect();
}

if (options.buildMas) {
  requireMacos("--build-mas");
  buildAndPackageMacosMas();
}

if (!options.skipBenchmark) {
  const benchmarkArgs = ["scripts/benchmark-macos-avif.mjs"];
  if (!isMacos && options.allowNonMacos) {
    benchmarkArgs.push("--allow-non-macos");
  }
  run("node", benchmarkArgs, "macOS AVIF benchmark");
}

if (!options.skipHeic) {
  runHeicSmokeIfConfigured();
}

if (options.notarizeDmg) {
  requireMacos("--notarize-dmg");
  runNotarization(options.notarizeDmg);
}

console.log("macOS runtime smoke completed.");

function runHeicSmokeIfConfigured() {
  const input = process.env.IMGCONVERT_MACOS_HEIC_SMOKE_INPUT;
  if (!input) {
    console.log("skipping HEIC ImageIO smoke: IMGCONVERT_MACOS_HEIC_SMOKE_INPUT is not set");
    return;
  }
  requireMacos("HEIC ImageIO smoke");

  const targetArch = expectedMacosArch();
  const host = physicalHostArch();
  if (targetArch === "arm64" && host === "x86_64") {
    console.log(
      `\nskipping HEIC ImageIO smoke: cannot execute ${targetArch} binary on ${host} host`,
    );
    return;
  }

  const cargoArgs = ["+1.100.1", "run", "--manifest-path", "apps/gpui/Cargo.toml"];
  if (options.target) {
    cargoArgs.push("--target", options.target);
  }
  cargoArgs.push("--bin", "imgconvert-gpui");

  run("cargo", cargoArgs, "macOS ImageIO HEIC path conversion smoke", {
    IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1",
    IMGCONVERT_PATH_CONVERT_SMOKE: "1",
    IMGCONVERT_PATH_CONVERT_SMOKE_INPUT: input,
    IMGCONVERT_PATH_CONVERT_SMOKE_FORMAT: process.env.IMGCONVERT_MACOS_HEIC_SMOKE_FORMAT ?? "png",
    IMGCONVERT_PATH_CONVERT_SMOKE_DIR:
      process.env.IMGCONVERT_MACOS_HEIC_SMOKE_DIR ?? path.join(ensureTmpRoot(), "heic"),
  });
}

function runNotarization(dmgPath) {
  if (!options.notaryProfile) {
    fail("notarization requires --notary-profile or IMGCONVERT_NOTARYTOOL_PROFILE");
  }
  if (!existsSync(dmgPath)) {
    fail(`DMG does not exist: ${dmgPath}`);
  }
  run(
    "xcrun",
    ["notarytool", "submit", dmgPath, "--keychain-profile", options.notaryProfile, "--wait"],
    "notarytool submit",
  );
  run("xcrun", ["stapler", "staple", dmgPath], "stapler staple");
  run(
    "spctl",
    ["--assess", "--type", "open", "--context", "context:primary-signature", "-v", dmgPath],
    "Gatekeeper assessment",
  );
  run(
    "node",
    [
      "scripts/check-macos-bundle-artifacts.mjs",
      "--profile=release",
      "--bundles=dmg",
      "--require-signed",
      "--require-notarized",
    ],
    "signed/notarized DMG artifact verification",
  );
}

function physicalHostArch() {
  if (isMacos && process.arch === "x64") {
    // Under Rosetta 2, x64 Node reports process.arch === "x64" on Apple Silicon.
    try {
      const arm64Capable = execFileSync("sysctl", ["-in", "hw.optional.arm64"], {
        encoding: "utf8",
      }).trim();
      if (arm64Capable === "1") {
        return "arm64";
      }
    } catch {
      // Fall back to Node process.arch when sysctl is unavailable.
    }
  }
  return process.arch === "x64" ? "x86_64" : "arm64";
}

function expectedMacosArch() {
  if (options.target === "x86_64-apple-darwin") {
    return "x86_64";
  }
  if (options.target === "aarch64-apple-darwin") {
    return "arm64";
  }
  return physicalHostArch();
}

function builtBinaryPath() {
  return options.target
    ? path.join(cargoTargetRoot(), options.target, "release", "imgconvert-gpui")
    : path.join(cargoTargetRoot(), "release", "imgconvert-gpui");
}

function buildAndPackageMacosDirect() {
  const outDir = path.join(repoRoot, "dist");
  const binary = builtBinaryPath();
  const identity = process.env.APPLE_SIGNING_IDENTITY?.trim() || "-";
  mkdirSync(outDir, { recursive: true });
  const cargoArgs = [
    "+1.100.1",
    "build",
    "--manifest-path",
    "apps/gpui/Cargo.toml",
    "--release",
    "--locked",
    "-p",
    "imgconvert-gpui",
  ];
  if (options.target) {
    cargoArgs.push("--target", options.target);
  }
  run("cargo", cargoArgs, "macOS GPUI direct release build", {
    MACOSX_DEPLOYMENT_TARGET: "12.0",
  });
  const dmgPath = runCaptureStdout(
    "bash",
    ["scripts/package-gpui-macos.sh", binary, outDir, identity],
    "macOS GPUI direct DMG packaging",
  ).trim();
  if (!dmgPath || !existsSync(dmgPath)) {
    fail(`expected packaged DMG path from package-gpui-macos.sh, got: ${dmgPath || "<empty>"}`);
  }
  // Ad-hoc builds (`identity === "-"`) intentionally omit `--require-signed`.
  const verifyArgs = [
    "scripts/check-macos-bundle-artifacts.mjs",
    "--bundles=dmg",
    `--artifact=${dmgPath}`,
    `--expected-architectures=${expectedMacosArch()}`,
  ];
  if (identity !== "-") {
    verifyArgs.push("--require-signed");
  }
  run("node", verifyArgs, "macOS GPUI DMG artifact verification");
  const hostArch = physicalHostArch();
  const targetArch = expectedMacosArch();
  const bundledExecutable = path.join(outDir, "ImgConvert.app", "Contents", "MacOS", "imgconvert");
  if (existsSync(bundledExecutable)) {
    if (targetArch === "arm64" && hostArch === "x86_64") {
      console.log(
        `\nskipping macOS Metal GPU probe: cross-built ${targetArch} binary on ${hostArch} host`,
      );
      return;
    }
    console.log("\n> macOS Metal GPU readiness probe");
    const probe = spawnSync(bundledExecutable, [], {
      cwd: repoRoot,
      env: { ...process.env, IMGCONVERT_GPU_PROBE_ONLY: "1" },
      stdio: "inherit",
    });
    if (probe.error) {
      fail(`macOS Metal GPU readiness probe failed to start: ${probe.error.message}`);
    }
    if (probe.status !== 0 && probe.status !== 71) {
      fail(`macOS Metal GPU readiness probe exited unexpectedly with code ${probe.status ?? 1}`);
    }
    console.log(`macOS Metal GPU readiness probe exited with code ${probe.status}`);
  }
}

function buildAndPackageMacosMas() {
  const outDir = path.join(repoRoot, "dist");
  const binary = builtBinaryPath();
  const identity = process.env.APPLE_SIGNING_IDENTITY?.trim() || "-";
  mkdirSync(outDir, { recursive: true });
  const cargoArgs = [
    "+1.100.1",
    "build",
    "--manifest-path",
    "apps/gpui/Cargo.toml",
    "--release",
    "--locked",
    "--no-default-features",
    "-p",
    "imgconvert-gpui",
  ];
  if (options.target) {
    cargoArgs.push("--target", options.target);
  }
  run("cargo", cargoArgs, "macOS GPUI MAS release build", {
    MACOSX_DEPLOYMENT_TARGET: "12.0",
    IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1",
    IMGCONVERT_DISABLE_UPDATER: "1",
  });
  run(
    "bash",
    ["scripts/package-gpui-macos.sh", binary, outDir, identity],
    "macOS GPUI MAS PKG packaging",
    {
      GPUI_MAS: "1",
      IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1",
      IMGCONVERT_DISABLE_UPDATER: "1",
    },
  );
}

function runCaptureStdout(command, args, label, extraEnv = {}) {
  console.log(`\n> ${label}`);
  const resolved = resolveCommand(command, args);
  const result = spawnSync(resolved.command, resolved.args, {
    cwd: repoRoot,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    stdio: ["inherit", "pipe", "inherit"],
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  if (result.error) {
    fail(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${label} failed with exit code ${result.status ?? 1}`);
  }
  return String(result.stdout ?? "");
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(repoRoot, process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function run(command, args, label, extraEnv = {}) {
  console.log(`\n> ${label}`);
  const resolved = resolveCommand(command, args);
  const result = spawnSync(resolved.command, resolved.args, {
    cwd: repoRoot,
    env: { ...process.env, ...extraEnv },
    stdio: "inherit",
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  if (result.error) {
    const hint =
      result.error.code === "ENOENT" && command === "pnpm"
        ? " (Node.js 26 no longer bundles corepack; install pnpm 12 or run via pnpm/action-setup)"
        : "";
    fail(`${label} failed to start: ${result.error.message}${hint}`);
  }
  if (result.status !== 0) {
    fail(`${label} failed with exit code ${result.status ?? 1}`);
  }
}

function requireMacos(feature) {
  if (!isMacos) {
    fail(`${feature} requires macOS`);
  }
}

function printHelp() {
  console.log(`Usage: node scripts/smoke-macos-runtime.mjs [options]

Options:
  --allow-non-macos       Allow non-macOS script preflight.
  --build-direct          Build direct GPUI .dmg candidate via scripts/package-gpui-macos.sh.
  --build-mas             Build MAS GPUI candidate via scripts/package-gpui-macos.sh (GPUI_MAS=1).
  --target=<triple>       Optional Rust macOS target (aarch64-apple-darwin or x86_64-apple-darwin).
  --skip-benchmark        Skip AVIF benchmark.
  --skip-heic             Skip HEIC path conversion smoke.
  --notarize-dmg=<path>   Submit, staple, and assess an existing DMG.
  --notary-profile=<name> Keychain profile for notarytool.

Environment:
  IMGCONVERT_MACOS_HEIC_SMOKE_INPUT   Optional .heic/.heif fixture for ImageIO smoke.
  IMGCONVERT_MACOS_HEIC_SMOKE_FORMAT  Output format for HEIC smoke, defaults to png.
  IMGCONVERT_MACOS_DMG                Existing DMG path for notarization.
  IMGCONVERT_NOTARYTOOL_PROFILE       notarytool keychain profile.
`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
