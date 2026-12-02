// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const CARGO_DEB_VERSION = "3.8.0";
export const CARGO_GENERATE_RPM_VERSION = "0.21.1";
export const APPIMAGETOOL_VERSION = "1.9.1";
export const APPIMAGE_RUNTIME_VERSION = "20251108";
export const MINISIGN_VERSION = "0.12";

export const APPIMAGETOOL_ARTIFACTS = Object.freeze({
  x86_64: Object.freeze({
    url: `https://github.com/AppImage/appimagetool/releases/download/${APPIMAGETOOL_VERSION}/appimagetool-x86_64.AppImage`,
    sha256: "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0",
  }),
  aarch64: Object.freeze({
    url: `https://github.com/AppImage/appimagetool/releases/download/${APPIMAGETOOL_VERSION}/appimagetool-aarch64.AppImage`,
    sha256: "f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158",
  }),
});

export const APPIMAGE_RUNTIME_ARTIFACTS = Object.freeze({
  x86_64: Object.freeze({
    url: `https://github.com/AppImage/type2-runtime/releases/download/${APPIMAGE_RUNTIME_VERSION}/runtime-x86_64`,
    sha256: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
  }),
  aarch64: Object.freeze({
    url: `https://github.com/AppImage/type2-runtime/releases/download/${APPIMAGE_RUNTIME_VERSION}/runtime-aarch64`,
    sha256: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
  }),
});

export const MINISIGN_ARCHIVE = Object.freeze({
  url: `https://github.com/jedisct1/minisign/releases/download/${MINISIGN_VERSION}/minisign-${MINISIGN_VERSION}-linux.tar.gz`,
  sha256: "9a599b48ba6eb7b1e80f12f36b94ceca7c00b7a5173c95c3efc88d9822957e73",
});

export const MINISIGN_BINARY_SHA256 = Object.freeze({
  x86_64: "2c74dffcc1c9a5ee55957c60971998ace2b89f22585631594ec2152c588af8db",
  aarch64: "cec9f88be8c975af76854a53b4d49c3d257feae38d916edb0d16fb55aacd3000",
});

// Host graphics, Wayland, GL, Vulkan, libc, and crypto libraries that must never
// be bundled inside an AppImage so the host GPU driver and glibc remain matched.
export const FORBIDDEN_APPIMAGE_LIB_PATTERNS = Object.freeze([
  /^libvulkan\.so(?:\.|$)/u,
  /^libGL(?:X|ESv\d|dispatch)?\.so(?:\.|$)/u,
  /^libEGL(?:_mesa)?\.so(?:\.|$)/u,
  /^libwayland-(?:client|server|egl|cursor)\.so(?:\.|$)/u,
  /^libdrm(?:_[A-Za-z0-9_]+)?\.so(?:\.|$)/u,
  /^libgbm\.so(?:\.|$)/u,
  /^libc\.so(?:\.|$)/u,
  /^libm\.so(?:\.|$)/u,
  /^libpthread\.so(?:\.|$)/u,
  /^libdl\.so(?:\.|$)/u,
  /^librt\.so(?:\.|$)/u,
  /^libresolv\.so(?:\.|$)/u,
  /^ld-linux-[A-Za-z0-9_-]+\.so(?:\.|$)/u,
  /^libstdc\+\+\.so(?:\.|$)/u,
  /^libgcc_s\.so(?:\.|$)/u,
  /^libgcrypt\.so(?:\.|$)/u,
  /^libgpg-error\.so(?:\.|$)/u,
]);

export function isForbiddenAppImageLibrary(fileName) {
  return FORBIDDEN_APPIMAGE_LIB_PATTERNS.some((pattern) => pattern.test(fileName));
}

// Small MIT/X11-licensed pure-userland XKB keyboard libraries required by
// GPUI's X11/Wayland backend that are NOT preinstalled on clean desktops
// (e.g. Ubuntu Xfce4, Fedora Cloud). Bundling this closed 3-library set keeps
// host graphics/Wayland/libc libraries untouched while making the AppImage
// self-contained on clean hosts.
export const APPIMAGE_BUNDLED_XKB_LIBRARIES = Object.freeze([
  "libxkbcommon-x11.so.0",
  "libxcb-xkb.so.1",
  "libxkbcommon.so.0",
]);

export function parseLddOutput(stdout) {
  const resolved = new Map();
  for (const rawLine of String(stdout ?? "").split(/\r?\n/u)) {
    const match = /^\s*([^\s=>]+)\s*=>\s*(\S+)\s+\(0x[0-9a-f]+\)\s*$/iu.exec(rawLine);
    if (!match) continue;
    const [, soname, resolvedPath] = match;
    if (resolvedPath !== "not") {
      resolved.set(soname, resolvedPath);
    }
  }
  return resolved;
}

export function findForbiddenElfRunpaths(readelfDynamicOutput) {
  const forbidden = [];
  for (const rawLine of String(readelfDynamicOutput ?? "").split(/\r?\n/u)) {
    const match = /\((?:RPATH|RUNPATH)\)\s+Library (?:rpath|runpath):\s+\[([^\]]*)\]/iu.exec(
      rawLine,
    );
    if (!match) continue;
    for (const rawEntry of match[1].split(":")) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      if (!entry.startsWith("$ORIGIN") && !entry.startsWith("${ORIGIN}")) {
        forbidden.push(entry);
      }
    }
  }
  return [...new Set(forbidden)];
}

export function expectedDebVersion(semver) {
  if (typeof semver !== "string" || !semver.trim()) {
    throw new Error("release version is required");
  }
  const withoutBuild = semver.split("+", 1)[0];
  const dash = withoutBuild.indexOf("-");
  return dash >= 0
    ? `${withoutBuild.slice(0, dash)}~${withoutBuild.slice(dash + 1)}`
    : withoutBuild;
}

export function expectedRpmVersion(semver) {
  return expectedDebVersion(semver);
}

/**
 * Converts a SemVer release string into an Arch PKGBUILD `pkgver` that contains
 * no hyphens and stays strictly monotonic under `vercmp` (e.g.
 * `0.4.0-alpha.1` -> `0.4.0alpha.1` < `0.4.0beta.1` < `0.4.0`).
 */
export function expectedAurPkgver(semver) {
  if (typeof semver !== "string" || !semver.trim()) {
    throw new Error("release version is required");
  }
  const withoutBuild = semver.trim().split("+", 1)[0];
  const dash = withoutBuild.indexOf("-");
  if (dash < 0) {
    return withoutBuild;
  }
  const core = withoutBuild.slice(0, dash);
  const pre = withoutBuild.slice(dash + 1).replaceAll("-", ".");
  if (!pre) {
    throw new Error(`invalid SemVer prerelease in ${semver}`);
  }
  return /^[A-Za-z]/u.test(pre) ? `${core}${pre}` : `${core}pre.${pre}`;
}

export function linuxArchDescriptor(archOrTarget = "") {
  const normalized = String(archOrTarget || process.arch)
    .trim()
    .toLowerCase();
  if (
    normalized === "x64" ||
    normalized === "x86_64" ||
    normalized === "amd64" ||
    normalized.includes("x86_64") ||
    /(?:^|[._/-])amd64(?:$|[._/-])/u.test(normalized)
  ) {
    return Object.freeze({
      debArch: "amd64",
      rpmArch: "x86_64",
      appImageArch: "amd64",
      appImageToolArch: "x86_64",
      updaterTarget: "linux-x86_64",
      rustTarget: "x86_64-unknown-linux-gnu",
    });
  }
  if (
    normalized === "arm64" ||
    normalized === "aarch64" ||
    normalized.includes("aarch64") ||
    /(?:^|[._/-])arm64(?:$|[._/-])/u.test(normalized)
  ) {
    return Object.freeze({
      debArch: "arm64",
      rpmArch: "aarch64",
      appImageArch: "aarch64",
      appImageToolArch: "aarch64",
      updaterTarget: "linux-aarch64",
      rustTarget: "aarch64-unknown-linux-gnu",
    });
  }
  throw new Error(`unsupported Linux architecture or target: ${archOrTarget}`);
}

export function linuxBundleArtifactNames(version, archOrTarget = "") {
  const arch = linuxArchDescriptor(archOrTarget);
  return Object.freeze({
    deb: `ImgConvert_${version}_${arch.debArch}.deb`,
    rpm: `ImgConvert-${version}-1.${arch.rpmArch}.rpm`,
    appimage: `ImgConvert_${version}_${arch.appImageArch}.AppImage`,
  });
}

export function sha256FileSync(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function verifyFileSha256(filePath, expectedSha256, label = filePath) {
  if (!existsSync(filePath) || statSync(filePath).size <= 0) {
    throw new Error(`${label} is missing or empty`);
  }
  const actual = sha256FileSync(filePath);
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`);
  }
  return actual;
}

export function toolCacheDir() {
  const configured = process.env.IMGCONVERT_TOOL_CACHE_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.join(os.homedir(), ".cache", "imgconvert", "tools");
}

async function downloadVerifiedFile(url, expectedSha256, destination, label) {
  if (existsSync(destination)) {
    try {
      verifyFileSha256(destination, expectedSha256, label);
      return destination;
    } catch {
      rmSync(destination, { force: true });
    }
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`failed to download ${label} from ${url}: HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `${label} download SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
    );
  }
  const tempPath = `${destination}.${process.pid}.tmp`;
  writeFileSync(tempPath, buffer);
  renameSync(tempPath, destination);
  return destination;
}

export async function ensureAppImageTool(archOrTarget = "") {
  const arch = linuxArchDescriptor(archOrTarget);
  const spec = APPIMAGETOOL_ARTIFACTS[arch.appImageToolArch];
  const configured = process.env.IMGCONVERT_APPIMAGETOOL?.trim();
  if (configured) {
    verifyFileSha256(configured, spec.sha256, `IMGCONVERT_APPIMAGETOOL (${arch.appImageToolArch})`);
    chmodSync(configured, statSync(configured).mode | 0o111);
    return configured;
  }
  const cached = path.join(
    toolCacheDir(),
    `appimagetool-${APPIMAGETOOL_VERSION}-${arch.appImageToolArch}.AppImage`,
  );
  await downloadVerifiedFile(
    spec.url,
    spec.sha256,
    cached,
    `appimagetool ${APPIMAGETOOL_VERSION} (${arch.appImageToolArch})`,
  );
  chmodSync(cached, 0o755);
  return cached;
}

export async function ensureAppImageRuntime(archOrTarget = "") {
  const arch = linuxArchDescriptor(archOrTarget);
  const spec = APPIMAGE_RUNTIME_ARTIFACTS[arch.appImageToolArch];
  const configured = process.env.IMGCONVERT_APPIMAGE_RUNTIME?.trim();
  if (configured) {
    verifyFileSha256(
      configured,
      spec.sha256,
      `IMGCONVERT_APPIMAGE_RUNTIME (${arch.appImageToolArch})`,
    );
    return configured;
  }
  const cached = path.join(
    toolCacheDir(),
    `type2-runtime-${APPIMAGE_RUNTIME_VERSION}-${arch.appImageToolArch}`,
  );
  await downloadVerifiedFile(
    spec.url,
    spec.sha256,
    cached,
    `AppImage type2-runtime ${APPIMAGE_RUNTIME_VERSION} (${arch.appImageToolArch})`,
  );
  return cached;
}

export async function ensureMinisign(archOrTarget = "") {
  const arch = linuxArchDescriptor(archOrTarget);
  const expectedBinarySha256 = MINISIGN_BINARY_SHA256[arch.appImageToolArch];
  const configured = process.env.IMGCONVERT_MINISIGN_BIN?.trim();
  if (configured) {
    verifyFileSha256(
      configured,
      expectedBinarySha256,
      `IMGCONVERT_MINISIGN_BIN (${arch.appImageToolArch})`,
    );
    chmodSync(configured, statSync(configured).mode | 0o111);
    return configured;
  }
  const cacheRoot = toolCacheDir();
  const archivePath = path.join(cacheRoot, `minisign-${MINISIGN_VERSION}-linux.tar.gz`);
  const binaryPath = path.join(cacheRoot, `minisign-${MINISIGN_VERSION}-${arch.appImageToolArch}`);
  if (existsSync(binaryPath)) {
    try {
      verifyFileSha256(
        binaryPath,
        expectedBinarySha256,
        `cached minisign ${MINISIGN_VERSION} (${arch.appImageToolArch})`,
      );
      chmodSync(binaryPath, statSync(binaryPath).mode | 0o111);
      return binaryPath;
    } catch {
      rmSync(binaryPath, { force: true });
    }
  }
  await downloadVerifiedFile(
    MINISIGN_ARCHIVE.url,
    MINISIGN_ARCHIVE.sha256,
    archivePath,
    `minisign ${MINISIGN_VERSION}`,
  );
  const extractDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-minisign-extract-"));
  try {
    const member = `minisign-linux/${arch.appImageToolArch}/minisign`;
    const extract = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir, member], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (extract.status !== 0) {
      throw new Error(`failed to extract ${member}: ${extract.stderr.trim()}`);
    }
    const extracted = path.join(extractDir, member);
    verifyFileSha256(
      extracted,
      expectedBinarySha256,
      `extracted minisign ${MINISIGN_VERSION} (${arch.appImageToolArch})`,
    );
    mkdirSync(cacheRoot, { recursive: true });
    const tempBin = `${binaryPath}.${process.pid}.tmp`;
    copyFileSync(extracted, tempBin);
    chmodSync(tempBin, 0o755);
    renameSync(tempBin, binaryPath);
    return binaryPath;
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}
