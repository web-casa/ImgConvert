// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveCommand } from "./lib/resolve-pnpm.mjs";

export { resolveCommand };

const ALLOWED_WINDOWS_BUNDLES = new Set(["msi", "nsis"]);
const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const isWindows = os.platform() === "win32";

function main() {
  const options = {
    allowNonWindows: false,
    buildDirect: false,
    profile: "release",
    bundles: "msi,nsis",
    installSmoke: false,
    skipConvertSmoke: false,
  };

  for (const arg of process.argv.slice(2)) {
    if (arg === "--") {
      continue;
    } else if (arg === "--allow-non-windows") {
      options.allowNonWindows = true;
    } else if (arg === "--build-direct") {
      options.buildDirect = true;
    } else if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length);
    } else if (arg.startsWith("--bundles=")) {
      options.bundles = arg.slice("--bundles=".length);
    } else if (arg === "--install-smoke") {
      options.installSmoke = true;
    } else if (arg === "--skip-convert-smoke") {
      options.skipConvertSmoke = true;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (!isWindows && !options.allowNonWindows) {
    fail(
      "Windows runtime smoke must run on Windows. Pass --allow-non-windows only for script preflight.",
    );
  }
  if (!["debug", "release"].includes(options.profile)) {
    fail(`unsupported profile: ${options.profile}`);
  }
  const parsedBundles = parseValidatedBundles(options.bundles);
  options.bundles = parsedBundles.join(",");
  if (options.installSmoke && !options.buildDirect) {
    fail("--install-smoke requires --build-direct");
  }

  run("pnpm", ["run", "release:windows:direct:check"], "Windows direct guardrails");
  run("pnpm", ["run", "release:windows:store:check"], "Windows store guardrails", {
    IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1",
  });

  if (!options.skipConvertSmoke) {
    runPackageConversionSmoke();
  }

  if (options.buildDirect) {
    run(
      "node",
      [
        "scripts/package-windows-gpui.mjs",
        `--profile=${options.profile}`,
        `--bundles=${options.bundles}`,
        ...(options.allowNonWindows ? ["--allow-non-windows"] : []),
      ],
      "build unsigned GPUI Windows direct installers",
    );
    if (options.installSmoke) {
      run(
        "node",
        [
          "scripts/smoke-windows-installers.mjs",
          `--profile=${options.profile}`,
          `--bundles=${options.bundles}`,
          ...(options.allowNonWindows ? ["--allow-non-windows"] : []),
        ],
        "Windows installer install smoke",
      );
    }
  }

  console.log("Windows runtime smoke completed.");
}

function runPackageConversionSmoke() {
  requireWindows("Windows package conversion smoke");
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "imgconvert-windows-smoke-"));
  const executable = path.join(
    cargoTargetRoot(),
    "debug",
    process.platform === "win32" ? "imgconvert-gpui.exe" : "imgconvert-gpui",
  );
  if (!existsSync(executable)) {
    run(
      "cargo",
      ["+1.100.1", "build", "--manifest-path", "apps/gpui/Cargo.toml", "--bin", "imgconvert-gpui"],
      "build Windows smoke binary",
    );
  }
  run(executable, [], "Windows package conversion smoke", {
    IMGCONVERT_PACKAGE_CONVERT_SMOKE: "1",
    IMGCONVERT_PACKAGE_CONVERT_SMOKE_FORMATS: "jpeg,webp,png,avif",
    IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR: path.join(tmpRoot, "convert"),
  });
}

function parseValidatedBundles(value) {
  const bundles = String(value)
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (bundles.length === 0) {
    fail("--bundles must specify at least one bundle (msi, nsis)");
  }
  const invalid = bundles.filter((entry) => !ALLOWED_WINDOWS_BUNDLES.has(entry));
  if (invalid.length > 0) {
    fail(`unsupported --bundles value: ${invalid.join(", ")} (expected msi, nsis)`);
  }
  return [...new Set(bundles)];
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
    fail(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${label} failed with exit code ${result.status ?? 1}`);
  }
}

function requireWindows(feature) {
  if (!isWindows) {
    fail(`${feature} requires Windows`);
  }
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function printHelp() {
  console.log(`Usage: node scripts/smoke-windows-runtime.mjs [options]

Options:
  --allow-non-windows     Allow non-Windows script preflight.
  --build-direct          Build GPUI unsigned MSI/NSIS direct installers.
  --profile=<profile>     release or debug, defaults to release.
  --bundles=<list>        Comma-separated Windows installer bundles, defaults to msi,nsis.
  --install-smoke         Install built installers and run hidden app smoke.
  --skip-convert-smoke    Skip hidden package conversion smoke.
`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main();
}
