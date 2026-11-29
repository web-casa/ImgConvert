// SPDX-License-Identifier: Apache-2.0

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const ALLOWED_UPDATE_HOSTS = Object.freeze([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

export function assertLegacyUpdaterVersion(version) {
  if (!/^v?0\.3\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("The legacy latest.json endpoint must never advertise GPUI 0.4.x or later");
  }
}

export function assertAllowedUpdateUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.port ||
    !ALLOWED_UPDATE_HOSTS.includes(url.hostname.toLowerCase())
  ) {
    throw new Error(
      "Package URLs must use credential-free HTTPS on an allowed GitHub release host",
    );
  }
  return url;
}

export function assertTrustedSignatureMetadata(encodedSignature, expected) {
  if (typeof encodedSignature !== "string" || !encodedSignature.trim()) {
    throw new Error("An updater signature is required");
  }
  const outer = Buffer.from(encodedSignature.trim(), "base64").toString("utf8");
  const lines = outer.replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (lines.length < 4) {
    throw new Error("Updater signature must be a base64-wrapped Minisign signature");
  }
  const bin1 = Buffer.from(lines[1].trim(), "base64");
  if (bin1.length !== 74) {
    throw new Error("Updater signature payload has invalid length");
  }
  // Minisign prehashed Ed25519 algorithm identifier is "ED" (0x45, 0x44).
  // Legacy non-prehashed "Ed" (0x45, 0x64) is rejected on latest-v2.json.
  if (bin1[0] !== 0x45 || bin1[1] !== 0x44) {
    throw new Error("Updater signature must use prehashed Minisign (ED) mode");
  }
  const bin2 = Buffer.from(lines[3].trim(), "base64");
  if (bin2.length !== 64) {
    throw new Error("Updater global signature has invalid length");
  }
  const trustedPrefix = "trusted comment: ";
  if (!lines[2].startsWith(trustedPrefix)) {
    throw new Error("Updater signature is missing trusted comment");
  }
  const trustedComment = lines[2].slice(trustedPrefix.length);
  const parsed = new Map();
  for (const token of trustedComment.split(/[;\s]+/)) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (!value) throw new Error(`Updater signature trusted comment has empty ${key}`);
    if (key === "version" || key === "target" || key === "format") {
      if (parsed.has(key)) {
        throw new Error(`Updater signature trusted comment duplicates ${key}`);
      }
      parsed.set(key, value);
    }
  }
  if (parsed.get("version") !== expected.version) {
    throw new Error("Updater signature trusted comment version does not match manifest version");
  }
  if (parsed.get("target") !== expected.target) {
    throw new Error("Updater signature trusted comment target does not match manifest target");
  }
  if ((parsed.get("format") ?? "").toLowerCase() !== expected.format.toLowerCase()) {
    throw new Error("Updater signature trusted comment format does not match manifest format");
  }
}

function numericVersion(value) {
  if (typeof value !== "string" || !/^\d+(?:\.\d+){0,2}$/.test(value)) {
    throw new Error("minimum_system_version must contain numeric dotted versions");
  }
  const parts = value.split(".").map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n) || n > 0xffffffff))
    throw new Error("System version is out of range");
  return [...parts, 0, 0].slice(0, 3);
}

export function createGpuiManifest(input) {
  const parsed =
    typeof input?.version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      input.version,
    );
  if (!parsed || (Number(parsed[1]) === 0 && Number(parsed[2]) < 4)) {
    throw new Error("GPUI manifests must use SemVer 0.4.0 or later");
  }
  const minimum = input.minimum_system_version;
  if (!minimum || typeof minimum !== "object")
    throw new Error("minimum_system_version is required");
  for (const [os, floor] of Object.entries({
    linux: [0, 0, 0],
    macos: [12, 0, 0],
    windows: [10, 0, 18362],
  })) {
    if (!(os in minimum)) continue;
    const actual = numericVersion(minimum[os]);
    const first = actual.findIndex((n, i) => n !== floor[i]);
    if (first >= 0 && actual[first] < floor[first])
      throw new Error("System version lowers the GPUI baseline");
  }
  const platforms = {};
  for (const [target, entry] of Object.entries(input.platforms ?? {})) {
    const match = /^(linux|macos|darwin|windows)-(x86_64|aarch64)$/.exec(target);
    if (!match) throw new Error(`Unsupported updater target: ${target}`);
    const os = match[1] === "darwin" ? "macos" : match[1];
    const canonicalTarget = `${os}-${match[2]}`;
    numericVersion(minimum[os]);
    const formats = { linux: ["appimage"], macos: ["app"], windows: ["nsis", "wix"] };
    if (!formats[os].includes(entry.format)) throw new Error(`Invalid update format for ${target}`);
    const url = assertAllowedUpdateUrl(entry.url);
    assertTrustedSignatureMetadata(entry.signature, {
      version: input.version,
      target: canonicalTarget,
      format: entry.format,
    });
    const normalized = { url: url.href, signature: entry.signature.trim(), format: entry.format };
    // Tauri uses darwin-*; cargo-packager-updater uses macos-*.
    const aliases = os === "macos" ? [`macos-${match[2]}`, `darwin-${match[2]}`] : [target];
    for (const alias of aliases) {
      if (platforms[alias] && JSON.stringify(platforms[alias]) !== JSON.stringify(normalized))
        throw new Error(`Conflicting updater aliases for ${alias}`);
      platforms[alias] = normalized;
    }
  }
  if (!Object.keys(platforms).length) throw new Error("At least one updater platform is required");
  return {
    version: input.version,
    ...(input.notes ? { notes: input.notes } : {}),
    minimum_system_version: minimum,
    platforms,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination || !destination.endsWith("latest-v2.json"))
    throw new Error("Usage: node scripts/gpui-updater-manifest.mjs INPUT OUTPUT/latest-v2.json");
  const manifest = createGpuiManifest(JSON.parse(readFileSync(source, "utf8")));
  writeFileSync(destination, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
}
