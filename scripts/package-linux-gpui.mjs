// SPDX-License-Identifier: Apache-2.0

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  APPIMAGE_BUNDLED_XKB_LIBRARIES,
  expectedDebVersion,
  expectedRpmVersion,
  isForbiddenAppImageLibrary,
  linuxArchDescriptor,
  linuxBundleArtifactNames,
  parseLddOutput,
} from "./linux-packaging-tools.mjs";
import { packAppImage } from "./scrub-linux-appimage.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const gpuiRoot = path.join(repoRoot, "apps", "gpui");

export const APP_RUN_SCRIPT = `#!/bin/sh
set -eu
HERE="$(dirname "$(readlink -f "$0")")"
export APPDIR="\${APPDIR:-$HERE}"
export LD_LIBRARY_PATH="$HERE/usr/lib\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export XDG_DATA_DIRS="$HERE/usr/share:\${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
exec "$HERE/usr/bin/imgconvert" "$@"
`;

export function parseOptions(argv) {
  const options = {
    profile: "release",
    target: "",
    bundles: ["deb", "rpm", "appimage"],
    features: "",
    skipBuild: false,
  };
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length).trim();
    } else if (arg.startsWith("--target=")) {
      options.target = arg.slice("--target=".length).trim();
    } else if (arg.startsWith("--bundles=")) {
      options.bundles = arg
        .slice("--bundles=".length)
        .split(",")
        .map((bundle) => bundle.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg.startsWith("--features=")) {
      options.features = arg.slice("--features=".length).trim();
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!["debug", "release"].includes(options.profile)) {
    throw new Error(`unsupported profile: ${options.profile}`);
  }
  if (options.bundles.length === 0) {
    throw new Error("--bundles must include at least one of deb, rpm, appimage");
  }
  for (const bundle of options.bundles) {
    if (!["deb", "rpm", "appimage"].includes(bundle)) {
      throw new Error(`unsupported Linux bundle: ${bundle}`);
    }
  }
  return options;
}

function binaryPath(options) {
  const parts = [gpuiRoot, "target"];
  if (options.target) parts.push(options.target);
  parts.push(options.profile, "imgconvert-gpui");
  return path.join(...parts);
}

function bundleRoot(options) {
  const parts = [gpuiRoot, "target"];
  if (options.target) parts.push(options.target);
  parts.push(options.profile, "bundle");
  return path.join(...parts);
}

function runCommand(command, args, { cwd = repoRoot, env = process.env, label } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: "inherit",
  });
  if (result.error) {
    throw new Error(`${label || command} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label || command} failed with exit code ${result.status}`);
  }
}

function buildBinary(options) {
  const args = [
    "+1.100.1",
    "build",
    "--manifest-path",
    "apps/gpui/Cargo.toml",
    "-p",
    "imgconvert-gpui",
    "--bin",
    "imgconvert-gpui",
    "--locked",
    "--no-default-features",
  ];
  if (options.profile === "release") {
    args.push("--release");
  }
  if (options.target) {
    args.push("--target", options.target);
  }
  if (options.features) {
    args.push("--features", options.features);
  }
  runCommand("cargo", args, { label: "cargo build imgconvert-gpui" });
}

function buildDeb(options, version, arch, names) {
  const outDir = path.join(bundleRoot(options), "deb");
  mkdirSync(outDir, { recursive: true });
  const outputPath = path.join(outDir, names.deb);
  rmSync(outputPath, { force: true });

  const args = [
    "-p",
    "imgconvert-gpui",
    "--no-build",
    "--no-strip",
    `--deb-version=${expectedDebVersion(version)}`,
    `--output=${outputPath}`,
  ];
  if (options.profile === "debug") {
    args.push("--profile=dev");
  }
  if (options.target) {
    args.push(`--target=${options.target}`);
  }
  runCommand("cargo-deb", args, { cwd: gpuiRoot, label: "cargo-deb" });
  if (!existsSync(outputPath) || statSync(outputPath).size <= 0) {
    throw new Error(`cargo-deb did not create ${path.relative(repoRoot, outputPath)}`);
  }
  console.log(`deb built: ${path.relative(repoRoot, outputPath)} (${arch.debArch})`);
  return outputPath;
}

function buildRpm(options, version, arch, names) {
  const outDir = path.join(bundleRoot(options), "rpm");
  mkdirSync(outDir, { recursive: true });
  const outputPath = path.join(outDir, names.rpm);
  rmSync(outputPath, { force: true });

  const rpmVersion = expectedRpmVersion(version);
  const args = [
    "-p",
    "crates/shell",
    "-a",
    arch.rpmArch,
    "--profile",
    options.profile,
    "--auto-req",
    "disabled",
    "--payload-compress",
    "gzip",
    "-s",
    `version = "${rpmVersion}"`,
    "-o",
    outputPath,
  ];
  if (options.target) {
    args.push("--target", options.target);
  }
  if (options.profile === "debug") {
    const binRel = options.target
      ? `target/${options.target}/debug/imgconvert-gpui`
      : "target/debug/imgconvert-gpui";
    args.push(
      "-s",
      `assets = [
        { source = "${binRel}", dest = "/usr/bin/imgconvert", mode = "0755" },
        { source = "../../packaging/linux/ImgConvert.desktop", dest = "/usr/share/applications/ImgConvert.desktop", mode = "0644" },
        { source = "../../packaging/appimagehub/com.ivmm.imgconvert.metainfo.xml", dest = "/usr/share/metainfo/com.ivmm.imgconvert.metainfo.xml", mode = "0644" },
        { source = "../../assets/brand/icons/32x32.png", dest = "/usr/share/icons/hicolor/32x32/apps/imgconvert.png", mode = "0644" },
        { source = "../../assets/brand/icons/128x128.png", dest = "/usr/share/icons/hicolor/128x128/apps/imgconvert.png", mode = "0644" },
        { source = "../../assets/brand/icons/128x128@2x.png", dest = "/usr/share/icons/hicolor/256x256/apps/imgconvert.png", mode = "0644" },
        { source = "../../LICENSE", dest = "/usr/share/doc/imgconvert/LICENSE", mode = "0644", doc = true },
        { source = "../../NOTICE", dest = "/usr/share/doc/imgconvert/NOTICE", mode = "0644", doc = true },
        { source = "THIRD_PARTY_LICENSES.md", dest = "/usr/share/doc/imgconvert/THIRD_PARTY_LICENSES.md", mode = "0644", doc = true },
      ]`,
    );
  }
  runCommand("cargo-generate-rpm", args, { cwd: gpuiRoot, label: "cargo-generate-rpm" });
  if (!existsSync(outputPath) || statSync(outputPath).size <= 0) {
    throw new Error(`cargo-generate-rpm did not create ${path.relative(repoRoot, outputPath)}`);
  }
  console.log(`rpm built: ${path.relative(repoRoot, outputPath)} (${arch.rpmArch})`);
  return outputPath;
}

async function buildAppImage(options, arch, names) {
  const outDir = path.join(bundleRoot(options), "appimage");
  const appDir = path.join(outDir, "ImgConvert.AppDir");
  const outputPath = path.join(outDir, names.appimage);
  rmSync(appDir, { recursive: true, force: true });
  rmSync(outputPath, { force: true });

  const copyPairs = [
    [binaryPath(options), "usr/bin/imgconvert", 0o755],
    [
      path.join(repoRoot, "packaging/linux/ImgConvert.desktop"),
      "usr/share/applications/ImgConvert.desktop",
      0o644,
    ],
    [
      path.join(repoRoot, "packaging/appimagehub/com.ivmm.imgconvert.metainfo.xml"),
      "usr/share/metainfo/com.ivmm.imgconvert.metainfo.xml",
      0o644,
    ],
    [
      path.join(repoRoot, "assets/brand/icons/32x32.png"),
      "usr/share/icons/hicolor/32x32/apps/imgconvert.png",
      0o644,
    ],
    [
      path.join(repoRoot, "assets/brand/icons/128x128.png"),
      "usr/share/icons/hicolor/128x128/apps/imgconvert.png",
      0o644,
    ],
    [
      path.join(repoRoot, "assets/brand/icons/128x128@2x.png"),
      "usr/share/icons/hicolor/256x256/apps/imgconvert.png",
      0o644,
    ],
    [path.join(repoRoot, "LICENSE"), "usr/share/doc/imgconvert/LICENSE", 0o644],
    [path.join(repoRoot, "NOTICE"), "usr/share/doc/imgconvert/NOTICE", 0o644],
    [
      path.join(gpuiRoot, "THIRD_PARTY_LICENSES.md"),
      "usr/share/doc/imgconvert/THIRD_PARTY_LICENSES.md",
      0o644,
    ],
  ];

  for (const [source, relativeDest, mode] of copyPairs) {
    if (!existsSync(source)) {
      throw new Error(`missing AppImage payload source: ${path.relative(repoRoot, source)}`);
    }
    const dest = path.join(appDir, relativeDest);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    chmodSync(dest, mode);
  }

  stageBundledAppImageLibraries(binaryPath(options), appDir);

  const appRun = path.join(appDir, "AppRun");
  writeFileSync(appRun, APP_RUN_SCRIPT, { mode: 0o755 });
  chmodSync(appRun, 0o755);

  symlinkSync("usr/share/applications/ImgConvert.desktop", path.join(appDir, "ImgConvert.desktop"));
  symlinkSync(
    "usr/share/icons/hicolor/256x256/apps/imgconvert.png",
    path.join(appDir, "imgconvert.png"),
  );
  symlinkSync("imgconvert.png", path.join(appDir, ".DirIcon"));

  await packAppImage({
    appDir,
    outputArtifact: outputPath,
    archOrTarget: options.target || arch.appImageToolArch,
  });
  return outputPath;
}

function defaultRunLdd(binary) {
  const result = spawnSync("ldd", [binary], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    throw new Error(`ldd failed to start for ${binary}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`ldd failed for ${binary}: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

export function resolveBundledAppImageLibraries(
  binary,
  requiredSonames = APPIMAGE_BUNDLED_XKB_LIBRARIES,
  { runLdd = defaultRunLdd, resolveRealPath = realpathSync } = {},
) {
  const required = new Set(requiredSonames);
  for (const soname of required) {
    if (isForbiddenAppImageLibrary(soname)) {
      throw new Error(`refusing to bundle forbidden host library inside AppImage: ${soname}`);
    }
  }
  const found = new Map();
  const visited = new Set();
  const queue = [binary];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const deps = parseLddOutput(runLdd(current));
    for (const [soname, depPath] of deps.entries()) {
      if (!required.has(soname) || found.has(soname)) continue;
      const real = resolveRealPath(depPath);
      found.set(soname, real);
      queue.push(real);
    }
  }

  const missing = [...required].filter((soname) => !found.has(soname));
  if (missing.length > 0) {
    throw new Error(
      `could not resolve required AppImage XKB runtime library/libraries via ldd for ${binary}: ${missing.join(", ")}`,
    );
  }
  return [...required].map((soname) => ({
    soname,
    sourcePath: found.get(soname),
  }));
}

function stageBundledAppImageLibraries(binary, appDir) {
  const libDir = path.join(appDir, "usr", "lib");
  mkdirSync(libDir, { recursive: true });
  const bundled = resolveBundledAppImageLibraries(binary);
  for (const { soname, sourcePath } of bundled) {
    const dest = path.join(libDir, soname);
    copyFileSync(sourcePath, dest);
    chmodSync(dest, 0o755);
  }
  console.log(
    `AppImage staged XKB runtime libraries: ${bundled.map((item) => item.soname).join(", ")}`,
  );
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const version = packageJson.version;
  const arch = linuxArchDescriptor(options.target || process.arch);
  const names = linuxBundleArtifactNames(version, options.target || process.arch);

  if (!options.skipBuild) {
    buildBinary(options);
  }
  const builtBinary = binaryPath(options);
  if (!existsSync(builtBinary) || statSync(builtBinary).size <= 0) {
    throw new Error(`GPUI binary not found: ${path.relative(repoRoot, builtBinary)}`);
  }

  for (const bundle of options.bundles) {
    if (bundle === "deb") {
      buildDeb(options, version, arch, names);
    } else if (bundle === "rpm") {
      buildRpm(options, version, arch, names);
    } else if (bundle === "appimage") {
      await buildAppImage(options, arch, names);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    await main();
  } catch (error) {
    console.error(`package-linux-gpui: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
