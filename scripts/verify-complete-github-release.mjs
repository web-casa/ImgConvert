// SPDX-License-Identifier: Apache-2.0

import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requiredGithubReleaseAssetNames } from "./github-release-assets.mjs";
import { validateReleaseTag } from "./github-release-client.mjs";
import { readExtensionManifest } from "./read-extension-manifest.mjs";
import { parseChecksumManifest } from "./refresh-github-release-checksums.mjs";
import { verifyWindowsReleaseAssetNames } from "./windows-release-assets.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const safeAssetName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    const options = parseOptions(process.argv.slice(2));
    if (options.help) {
      printHelp();
    } else {
      const result = verifyCompleteGithubRelease(options);
      console.log(
        `complete GitHub Release candidate verified (${result.assets.length} assets, ${result.releaseTag})`,
      );
    }
  } catch (error) {
    console.error(
      `verify-complete-github-release: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

export function parseOptions(argv) {
  const options = {
    assetsDir: "",
    releaseNotes: "",
    releaseTag: "",
    extensionVersion: "",
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg.startsWith("--assets-dir=")) {
      options.assetsDir = arg.slice("--assets-dir=".length).trim();
    } else if (arg.startsWith("--release-notes=")) {
      options.releaseNotes = arg.slice("--release-notes=".length).trim();
    } else if (arg.startsWith("--extension-version=")) {
      options.extensionVersion = arg.slice("--extension-version=".length).trim();
    } else if (arg.startsWith("--release-tag=")) {
      options.releaseTag = arg.slice("--release-tag=".length).trim();
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!options.help) {
    if (!options.extensionVersion)
      throw new Error("--extension-version=<tagged extension version> is required");
    if (!options.assetsDir) throw new Error("--assets-dir=<directory> is required");
    if (!options.releaseTag) throw new Error("--release-tag=v<version> is required");
    if (!options.releaseNotes) throw new Error("--release-notes=<file> is required");
  }
  return options;
}

export function verifyCompleteGithubRelease({
  assetsDir,
  releaseNotes,
  releaseTag,
  extensionVersion,
}) {
  validateReleaseTag(releaseTag);
  if (
    typeof extensionVersion !== "string" ||
    !/^\d+\.\d+\.\d+(?:\.\d+)?$/u.test(extensionVersion)
  ) {
    throw new Error("extension version must be the numeric version from the release tag");
  }
  const version = releaseTag.slice(1);
  const directory = path.resolve(assetsDir);
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
    throw new Error(`asset directory does not exist: ${directory}`);
  }

  const assets = readdirSync(directory, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const name of assets) {
    const assetPath = path.join(directory, name);
    if (!safeAssetName.test(name)) throw new Error(`unsafe release asset name: ${name}`);
    const stat = lstatSync(assetPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
      throw new Error(`release asset must be a non-empty regular file: ${name}`);
    }
  }

  verifyWindowsReleaseAssetNames(assets, version);
  for (const browser of ["chrome", "edge"]) {
    const expected = `imgconvert-${browser}-mv3-${extensionVersion}.zip`;
    const candidates = assets.filter(
      (name) => name.startsWith(`imgconvert-${browser}-mv3-`) && /\.zip$/iu.test(name),
    );
    if (candidates.length !== 1 || candidates[0] !== expected) {
      throw new Error(`${browser} extension ZIP must match tagged version ${extensionVersion}`);
    }
    const manifest = readExtensionManifest(path.join(directory, expected));
    if (manifest.version !== extensionVersion) {
      throw new Error(`${browser} extension manifest version does not match ${extensionVersion}`);
    }
  }

  const expectedAssets = new Set(requiredGithubReleaseAssetNames(version, extensionVersion));
  for (const name of expectedAssets) {
    if (!assets.includes(name)) throw new Error(`missing required release asset: ${name}`);
  }
  for (const name of assets) {
    if (!expectedAssets.has(name)) throw new Error(`unexpected release asset: ${name}`);
  }

  const checksumPath = path.join(directory, "SHA256SUMS");
  if (!assets.includes("SHA256SUMS")) throw new Error("SHA256SUMS is missing");
  const checksums = parseChecksumManifest(readFileSync(checksumPath, "utf8"));
  for (const suffix of ["", ".sig"]) {
    const original = `ImgConvert_${version}_amd64.AppImage${suffix}`;
    const alias = `ImgConvert-${version}-x86_64.AppImage${suffix}`;
    if (checksums.get(original) !== checksums.get(alias)) {
      throw new Error(`AppImageHub alias must have the same digest as ${original}`);
    }
  }
  const expectedChecksumNames = assets.filter((name) => name !== "SHA256SUMS");
  if (
    checksums.size !== expectedChecksumNames.length ||
    expectedChecksumNames.some((name) => !checksums.has(name))
  ) {
    throw new Error("SHA256SUMS does not cover exactly every release asset");
  }

  const notesPath = path.resolve(releaseNotes);
  if (!existsSync(notesPath) || !lstatSync(notesPath).isFile()) {
    throw new Error(`release notes do not exist: ${notesPath}`);
  }
  const notes = readFileSync(notesPath, "utf8");
  if (!hasVisibleWindowsSmartScreenWarning(notes)) {
    throw new Error(
      "release notes must visibly warn that Windows installers are unsigned and may trigger SmartScreen",
    );
  }

  return { assets, releaseTag };
}

function hasVisibleWindowsSmartScreenWarning(notes) {
  // Strip HTML/Markdown comments so hidden text cannot satisfy the user-facing
  // SmartScreen risk disclosure required by AGENTS.md.
  const visible = notes.replace(/<!--[\s\S]*?-->/gu, "");
  const paragraphs = visible
    .split(/\r?\n[ \t]*\r?\n/u)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  return paragraphs.some(
    (paragraph) =>
      /\bWindows\b/iu.test(paragraph) &&
      /(?:\bunsigned\b|未签名)/iu.test(paragraph) &&
      /\bSmartScreen\b/iu.test(paragraph),
  );
}

function printHelp() {
  console.log(`Usage: node scripts/verify-complete-github-release.mjs \\
  --assets-dir=<directory> --release-tag=v<version> --release-notes=<file> --extension-version=<version>

Verifies the mandatory Linux, macOS, Windows, Chrome-extension, and
Edge-extension direct-download matrix (per AGENTS.md), the merged checksum
manifest, and the required Windows SmartScreen warning.
`);
}
