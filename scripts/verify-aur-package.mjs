// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const packageDir = path.join(repoRoot, "target", "aur", "imgconvert-bin");
const failures = [];
let dockerValidation = false;
let installSmoke = false;
let appImageArtifact = path.join(
  repoRoot,
  "target",
  "appimagehub",
  `ImgConvert-${packageJson.version}-x86_64.AppImage`,
);

for (const arg of process.argv.slice(2)) {
  if (arg === "--") {
    continue;
  } else if (arg === "--docker") {
    dockerValidation = true;
    continue;
  } else if (arg === "--install-smoke") {
    installSmoke = true;
    continue;
  } else if (arg.startsWith("--artifact=")) {
    appImageArtifact = path.resolve(repoRoot, arg.slice("--artifact=".length));
    continue;
  }
  fail(`unknown argument: ${arg}`);
}

if (installSmoke && !dockerValidation) {
  fail("--install-smoke requires --docker");
}

for (const name of ["PKGBUILD", ".SRCINFO", "imgconvert", "LICENSE"]) {
  const file = path.join(packageDir, name);
  if (!existsSync(file) || statSync(file).size === 0) {
    failures.push(`missing or empty generated AUR file: ${name}`);
  }
}

if (existsSync(packageDir)) {
  for (const entry of readdirSync(packageDir)) {
    if (entry.endsWith(".AppImage")) {
      failures.push(`AUR repository must not contain binary artifact: ${entry}`);
    }
  }
}

if (failures.length === 0) {
  const pkgbuild = readFileSync(path.join(packageDir, "PKGBUILD"), "utf8");
  const srcinfo = readFileSync(path.join(packageDir, ".SRCINFO"), "utf8");
  if (/@[A-Z0-9_]+@/u.test(pkgbuild) || /\bSKIP\b/u.test(pkgbuild)) {
    failures.push("generated PKGBUILD contains an unresolved placeholder or SKIP checksum");
  }
  if (/@[A-Z0-9_]+@/u.test(srcinfo) || /\bSKIP\b/u.test(srcinfo)) {
    failures.push("generated .SRCINFO contains an unresolved placeholder or SKIP checksum");
  }
  if (!srcinfo.includes("pkgbase = imgconvert-bin")) {
    failures.push("generated .SRCINFO has the wrong pkgbase");
  }

  const syntax = spawnSync("bash", ["-n", path.join(packageDir, "PKGBUILD")], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (syntax.status !== 0) {
    failures.push(`PKGBUILD shell syntax failed: ${syntax.stderr.trim()}`);
  }

  if (dockerValidation) {
    validateWithArchMakepkg(srcinfo);
    if (installSmoke && failures.length === 0) {
      smokeInstallInArchDocker();
    }
  }
}

if (failures.length > 0) {
  console.error("AUR package check failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log(`AUR package check passed: ${path.relative(repoRoot, packageDir)}`);

function validateWithArchMakepkg(expected) {
  const docker = resolveDockerCommand();
  const script = [
    "set -e",
    "useradd --create-home builder",
    "cp -a /input /home/builder/pkg",
    "chown -R builder:builder /home/builder/pkg",
    'runuser -u builder -- bash -lc "cd /home/builder/pkg && makepkg --printsrcinfo"',
  ].join("\n");
  const result = spawnSync(
    docker.command,
    [
      ...docker.prefixArgs,
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "--volume",
      `${packageDir}:/input:ro`,
      "archlinux:base-devel",
      "bash",
      "-lc",
      script,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.status !== 0) {
    failures.push(`Arch makepkg validation failed: ${result.stderr.trim()}`);
    return;
  }
  if (normalize(result.stdout) !== normalize(expected)) {
    failures.push("generated .SRCINFO differs from makepkg --printsrcinfo");
  }
}

function smokeInstallInArchDocker() {
  if (!existsSync(appImageArtifact) || statSync(appImageArtifact).size === 0) {
    failures.push(
      `--install-smoke requires canonical x86_64 AppImage: ${path.relative(repoRoot, appImageArtifact)}`,
    );
    return;
  }
  const docker = resolveDockerCommand();
  const appImageName = path.basename(appImageArtifact);
  const script = [
    "set -euo pipefail",
    "pacman -Sy --noconfirm --needed vulkan-swrast",
    "useradd --create-home builder",
    "cp -a /input /home/builder/pkg",
    `cp /artifact ${quoteShell(`/home/builder/pkg/${appImageName}`)}`,
    "chown -R builder:builder /home/builder/pkg",
    'deps="$(runuser -u builder -- bash -lc "cd /home/builder/pkg && makepkg --printsrcinfo" | awk \'/^[[:space:]]*depends = / { print $3 }\')"',
    "pacman -S --noconfirm --needed $deps",
    'runuser -u builder -- bash -lc "cd /home/builder/pkg && makepkg --nodeps --noconfirm"',
    "pacman -U --noconfirm /home/builder/pkg/imgconvert-bin-*.pkg.tar.*",
    'probe_out="$(IMGCONVERT_VULKAN_PROBE_ONLY=1 imgconvert)"',
    'echo "$probe_out"',
    'case "$probe_out" in "imgconvert vulkan probe: hardware "*|"imgconvert vulkan probe: software "*) ;; *) echo "unexpected AUR Vulkan probe output: $probe_out" >&2; exit 1 ;; esac',
    'smoke_dir="$(mktemp -d /tmp/imgconvert-aur-smoke-XXXXXX)"',
    "trap 'rm -rf \"$smoke_dir\"' EXIT",
    'smoke_out="$(IMGCONVERT_DISABLE_EXTERNAL_CODECS=1 IMGCONVERT_PACKAGE_CONVERT_SMOKE=1 IMGCONVERT_PACKAGE_CONVERT_SMOKE_FORMATS=jpeg,webp,png,avif IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR="$smoke_dir" imgconvert)"',
    'echo "$smoke_out"',
    'printf "%s\\n" "$smoke_out" | grep -Fq "imgconvert package conversion smoke passed: jpeg,webp,png,avif"',
    'for ext in jpg webp png avif; do test -s "$smoke_dir/smoke.$ext"; done',
  ].join("\n");
  const result = spawnSync(
    docker.command,
    [
      ...docker.prefixArgs,
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "--volume",
      `${packageDir}:/input:ro`,
      "--volume",
      `${appImageArtifact}:/artifact:ro`,
      "archlinux:base-devel",
      "bash",
      "-lc",
      script,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.status !== 0) {
    failures.push(
      `Arch AUR install smoke failed: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
}

function quoteShell(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function resolveDockerCommand() {
  if (commandSucceeds("docker", ["info"])) {
    return { command: "docker", prefixArgs: [] };
  }
  if (commandSucceeds("sudo", ["-n", "docker", "info"])) {
    return { command: "sudo", prefixArgs: ["-n", "docker"] };
  }
  fail("Docker is required for --docker AUR validation");
}

function commandSucceeds(command, args) {
  return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

function normalize(value) {
  return `${value.trimEnd()}\n`;
}

function fail(message) {
  console.error(`verify-aur-package: ${message}`);
  process.exit(1);
}
