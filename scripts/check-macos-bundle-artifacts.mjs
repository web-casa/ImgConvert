// SPDX-License-Identifier: Apache-2.0

import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const macosPrivacyManifest = "PrivacyInfo.xcprivacy";
const macosMediaLibraryUsageDescription =
  "ImgConvert scans the contents of folders you explicitly select, including a selected folder in your media library, to find image files for the local conversion queue. For example, it can convert album-art images in that folder locally; it does not read Apple Music playback or listening activity.";
const ALLOWED_DMG_METADATA_ENTRIES = new Set([
  ".DS_Store",
  ".VolumeIcon.icns",
  ".background",
  ".fseventsd",
  ".Trashes",
  ".TemporaryItems",
]);

const options = {
  profile: "release",
  target: "",
  bundles: ["dmg"],
  requireSigned: false,
  requireNotarized: false,
  requireMas: false,
  installSmoke: false,
  expectedArchitectures: [],
  artifacts: [],
};

let packageJson = null;
let expectedArchitectures = [];
const failures = [];
const verified = [];

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main();
}

function main() {
  for (const arg of process.argv.slice(2)) {
    if (arg === "--") {
      continue;
    } else if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length);
    } else if (arg.startsWith("--target=")) {
      options.target = arg.slice("--target=".length).trim();
    } else if (arg.startsWith("--bundles=")) {
      options.bundles = arg
        .slice("--bundles=".length)
        .split(",")
        .map((bundle) => bundle.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === "--require-signed") {
      options.requireSigned = true;
    } else if (arg === "--require-notarized") {
      options.requireNotarized = true;
    } else if (arg === "--require-mas") {
      options.requireMas = true;
    } else if (arg === "--install-smoke") {
      options.installSmoke = true;
    } else if (arg.startsWith("--expected-architectures=")) {
      const value = arg.slice("--expected-architectures=".length);
      if (!value.trim()) {
        fail("--expected-architectures requires at least one architecture");
      }
      options.expectedArchitectures = value
        .split(",")
        .map((architecture) => normalizeMacArchitecture(architecture))
        .filter(Boolean);
    } else if (arg.startsWith("--artifact=")) {
      options.artifacts.push(path.resolve(arg.slice("--artifact=".length)));
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (!["debug", "release"].includes(options.profile)) {
    fail(`unsupported profile: ${options.profile}`);
  }
  if (
    options.target &&
    !["aarch64-apple-darwin", "x86_64-apple-darwin", "universal-apple-darwin"].includes(
      options.target,
    )
  ) {
    fail(`unsupported macOS target: ${options.target}`);
  }
  if (new Set(options.expectedArchitectures).size !== options.expectedArchitectures.length) {
    fail("--expected-architectures must not contain duplicate architectures");
  }

  for (const bundle of options.bundles) {
    if (!["app", "dmg"].includes(bundle)) {
      fail(`unsupported macOS bundle: ${bundle}`);
    }
  }
  if (options.artifacts.length > 0 && options.bundles.length !== 1) {
    fail("--artifact requires exactly one --bundles value");
  }

  packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const expectedName = "ImgConvert";
  // Artifact filenames carry the full release version (e.g. 0.4.0-alpha.1), while
  // Apple Info.plist CFBundleShortVersionString only accepts numeric components (0.4.0).
  const expectedReleaseVersion =
    process.env.IMGCONVERT_EXPECTED_RELEASE_VERSION || packageJson.version;
  const expectedBundleVersion =
    process.env.IMGCONVERT_EXPECTED_BUNDLE_VERSION || shortNumericVersion(expectedReleaseVersion);
  expectedArchitectures = resolveExpectedArchitectures();
  const bundleRoot = path.join(
    cargoTargetRoot(),
    ...(options.target ? [options.target] : []),
    options.profile,
    "bundle",
  );

  for (const bundle of options.bundles) {
    const bundleDir = path.join(bundleRoot, bundle === "app" ? "macos" : bundle);
    const artifacts =
      options.artifacts.length > 0
        ? options.artifacts
        : collectFiles(bundleDir).filter((file) => {
            if (bundle === "dmg") return file.toLowerCase().endsWith(".dmg");
            return file.toLowerCase().endsWith(".app");
          });
    if (artifacts.length === 0) {
      failures.push(`missing ${bundle} artifact under ${path.relative(repoRoot, bundleDir)}`);
      continue;
    }

    for (const artifact of artifacts) {
      const expectedExtension = bundle === "dmg" ? ".dmg" : ".app";
      if (!artifact.toLowerCase().endsWith(expectedExtension)) {
        failures.push(`explicit artifact does not match ${bundle}: ${artifact}`);
        continue;
      }
      if (!existsSync(artifact)) {
        failures.push(`explicit artifact does not exist: ${artifact}`);
        continue;
      }
      verifyArtifact(bundle, artifact, expectedName, expectedReleaseVersion, expectedBundleVersion);
    }
  }

  for (const item of verified) {
    console.log(`ok ${path.relative(repoRoot, item.artifact)} (${item.size} bytes)`);
  }

  if (failures.length > 0) {
    console.error("macOS bundle artifact check failed:");
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    process.exit(1);
  }

  console.log(`macOS bundle artifact check passed (${verified.length} artifact(s)).`);
}

export function shortNumericVersion(version) {
  return String(version ?? "").replace(/[-+].*$/, "");
}

function verifyArtifact(
  bundle,
  artifact,
  expectedName,
  expectedReleaseVersion,
  expectedBundleVersion,
) {
  const basename = path.basename(artifact);
  const size = statSync(artifact).size;
  if (size <= 0) {
    failures.push(`empty artifact: ${path.relative(repoRoot, artifact)}`);
    return;
  }
  if (!basename.toLowerCase().includes(expectedName.toLowerCase())) {
    failures.push(
      `artifact name must include ${expectedName}: ${path.relative(repoRoot, artifact)}`,
    );
    return;
  }
  if (bundle === "dmg" && !basename.includes(expectedReleaseVersion)) {
    failures.push(
      `DMG artifact name does not contain release version ${expectedReleaseVersion}: ${path.relative(repoRoot, artifact)}`,
    );
    return;
  }
  if (bundle === "app") {
    verifyAppBundle(artifact, expectedName, expectedBundleVersion);
  }
  if (bundle === "dmg") {
    verifyDmgEnvelope(artifact);
    if (process.platform === "darwin") {
      verifyAppsInsideMountedDmg(artifact, expectedName, expectedBundleVersion);
    }
  }
  if (options.requireSigned && bundle !== "dmg") {
    verifyCodesign(artifact);
  }
  if (options.requireMas && bundle === "app") {
    verifyMasAppBundle(artifact, "com.ivmm.imgconvert");
  }
  if (options.requireNotarized) {
    verifyGatekeeper(artifact);
  }
  verified.push({ artifact, size });
}

function verifyAppBundle(appPath, expectedName, expectedVersion) {
  const infoPlist = path.join(appPath, "Contents", "Info.plist");
  const executableName =
    process.platform === "darwin" && existsSync(infoPlist)
      ? readPlistValue(infoPlist, "CFBundleExecutable")
      : null;
  const executableCandidates = [
    executableName,
    expectedName,
    packageJson.name,
    "imgconvert",
  ].filter(Boolean);
  const executable = executableCandidates
    .map((name) => path.join(appPath, "Contents", "MacOS", name))
    .find((candidate) => existsSync(candidate));
  if (!existsSync(infoPlist)) {
    failures.push(`missing app Info.plist: ${path.relative(repoRoot, appPath)}`);
  }
  if (!executable) {
    failures.push(
      `missing app executable under ${path.relative(repoRoot, path.join(appPath, "Contents", "MacOS"))}`,
    );
  }
  if (executable && process.platform === "darwin") {
    verifyAppMachOBinaries(appPath, executable);
  }
  if (process.platform === "darwin" && existsSync(infoPlist)) {
    const name = readPlistValue(infoPlist, "CFBundleName");
    const shortVersion = readPlistValue(infoPlist, "CFBundleShortVersionString");
    const identifier = readPlistValue(infoPlist, "CFBundleIdentifier");
    if (name && name !== expectedName) {
      failures.push(`unexpected CFBundleName ${name}, expected ${expectedName}`);
    }
    if (shortVersion && shortVersion !== expectedVersion) {
      failures.push(
        `unexpected CFBundleShortVersionString ${shortVersion}, expected ${expectedVersion}`,
      );
    }
    if (identifier && identifier !== "com.ivmm.imgconvert") {
      failures.push(`unexpected CFBundleIdentifier ${identifier}`);
    }
  }
}

function verifyCodesign(artifact) {
  if (process.platform !== "darwin") {
    failures.push("--require-signed can only be verified on macOS");
    return;
  }
  verifyCodesignTarget(artifact);
  if (artifact.toLowerCase().endsWith(".app")) {
    verifyNestedCodeSignatures(artifact);
  }
}

function verifyDmgEnvelope(dmgPath) {
  if (options.requireSigned) {
    if (process.platform !== "darwin") {
      failures.push("--require-signed can only be verified on macOS");
      return;
    }
    const result = spawnSync("codesign", ["--verify", "--strict", "--verbose=2", dmgPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (result.status !== 0) {
      failures.push(
        `codesign verification failed for DMG envelope ${path.relative(repoRoot, dmgPath)}: ${result.stderr.trim()}`,
      );
    }
    verifyDirectSigningAuthority(dmgPath);
  }
  if (options.requireNotarized) {
    if (process.platform !== "darwin") {
      failures.push("--require-notarized can only be verified on macOS");
      return;
    }
    const stapler = spawnSync("xcrun", ["stapler", "validate", dmgPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (stapler.status !== 0) {
      const details = `${stapler.stdout ?? ""}\n${stapler.stderr ?? ""}`.trim();
      failures.push(
        `stapler ticket validation failed for DMG envelope ${path.relative(repoRoot, dmgPath)}: ${details || "unknown error"}`,
      );
    }
  }
}

export function validateMountedDmgEntries(entries, expectedName = "ImgConvert") {
  const expectedApp = `${expectedName}.app`;
  const errors = [];
  let appCount = 0;

  for (const entry of entries) {
    if (entry.name === expectedApp) {
      if (!entry.isDirectory || entry.isSymbolicLink) {
        errors.push(`mounted DMG root ${expectedApp} must be a real bundle directory`);
      } else {
        appCount += 1;
      }
      continue;
    }
    if (entry.name === "Applications") {
      if (!entry.isSymbolicLink || entry.linkTarget !== "/Applications") {
        errors.push(
          `mounted DMG Applications entry must symlink to /Applications (got ${entry.linkTarget ?? "non-symlink"})`,
        );
      }
      continue;
    }
    if (ALLOWED_DMG_METADATA_ENTRIES.has(entry.name)) {
      continue;
    }
    errors.push(`unexpected payload inside mounted DMG root: ${entry.name}`);
  }

  if (appCount !== 1) {
    errors.push(`mounted DMG root must contain exactly one ${expectedApp} (found ${appCount})`);
  }
  return errors;
}

function verifyAppsInsideMountedDmg(dmgPath, expectedName, expectedVersion) {
  const mountPoint = mkdtempSync(path.join(os.tmpdir(), "imgconvert-dmg-mount-"));
  const attach = spawnSync(
    "hdiutil",
    ["attach", dmgPath, "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mountPoint],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, PAGER: "/bin/cat" },
      input: "Y\n",
    },
  );
  if (attach.status !== 0) {
    const details = `${attach.stdout ?? ""}\n${attach.stderr ?? ""}`.trim();
    failures.push(`failed to mount DMG for codesign verification: ${details || "unknown error"}`);
    return [];
  }
  try {
    const rootEntries = readdirSync(mountPoint).map((name) => {
      const fullPath = path.join(mountPoint, name);
      const stats = lstatSync(fullPath);
      return {
        name,
        isDirectory: stats.isDirectory(),
        isSymbolicLink: stats.isSymbolicLink(),
        linkTarget: stats.isSymbolicLink() ? readlinkSync(fullPath) : null,
      };
    });
    for (const error of validateMountedDmgEntries(rootEntries, expectedName)) {
      failures.push(`${error} (${path.relative(repoRoot, dmgPath)})`);
    }
    const apps = collectFiles(mountPoint).filter((file) => file.toLowerCase().endsWith(".app"));
    if (apps.length !== 1) {
      failures.push(
        `mounted DMG must contain exactly one .app bundle (found ${apps.length}): ${path.relative(repoRoot, dmgPath)}`,
      );
    }
    for (const app of apps) {
      verifyAppBundle(app, expectedName, expectedVersion);
      if (options.requireSigned) {
        verifyCodesign(app);
      }
      if (options.installSmoke) {
        runInstalledAppSmoke(app, expectedName);
      }
    }
  } finally {
    const detach = spawnSync("hdiutil", ["detach", mountPoint, "-quiet"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (detach.status === 0) {
      rmSync(mountPoint, { recursive: true, force: true });
    } else {
      failures.push(`failed to detach verified DMG: ${detach.stderr.trim() || "unknown error"}`);
    }
  }
}

export function verifyInstallSmokeOutput(stdout, outputDir) {
  const errors = [];
  const expectedMarker = "imgconvert package conversion smoke passed: jpeg,webp,png,avif";
  if (!String(stdout ?? "").includes(expectedMarker)) {
    errors.push(`installed app smoke output missing marker: ${expectedMarker}`);
  }
  for (const ext of ["jpg", "webp", "png", "avif"]) {
    const file = path.join(outputDir, `smoke.${ext}`);
    if (!existsSync(file) || !lstatSync(file).isFile() || statSync(file).size <= 0) {
      errors.push(`installed app smoke did not produce non-empty smoke.${ext}`);
    }
  }
  return errors;
}

function runInstalledAppSmoke(mountedAppPath, expectedName) {
  if (process.platform !== "darwin") {
    failures.push("--install-smoke can only be executed on macOS");
    return;
  }
  const installRoot = mkdtempSync(path.join(os.tmpdir(), "imgconvert-dmg-install-smoke-"));
  const installedApp = path.join(installRoot, `${expectedName}.app`);
  const smokeOutputDir = path.join(installRoot, "smoke-out");
  try {
    const copy = spawnSync("ditto", [mountedAppPath, installedApp], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (copy.status !== 0) {
      failures.push(
        `failed to install ${expectedName}.app from mounted DMG: ${(copy.stderr || copy.stdout).trim()}`,
      );
      return;
    }
    const infoPlist = path.join(installedApp, "Contents", "Info.plist");
    const executableName = existsSync(infoPlist)
      ? readPlistValue(infoPlist, "CFBundleExecutable")
      : null;
    const executable = [executableName, expectedName, "imgconvert-gpui", "imgconvert"]
      .filter(Boolean)
      .map((name) => path.join(installedApp, "Contents", "MacOS", name))
      .find((candidate) => existsSync(candidate));
    if (!executable) {
      failures.push(`installed app is missing its Mach-O executable: ${installedApp}`);
      return;
    }
    const smoke = spawnSync(executable, [], {
      cwd: installRoot,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1",
        IMGCONVERT_PACKAGE_CONVERT_SMOKE: "1",
        IMGCONVERT_PACKAGE_CONVERT_SMOKE_FORMATS: "jpeg,webp,png,avif",
        IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR: smokeOutputDir,
      },
    });
    if (smoke.error || smoke.status !== 0) {
      const details = [smoke.error?.message, smoke.stdout, smoke.stderr].filter(Boolean).join("\n");
      failures.push(
        `installed app conversion smoke failed (exit ${smoke.status ?? "signal"}): ${details.trim()}`,
      );
      return;
    }
    failures.push(...verifyInstallSmokeOutput(smoke.stdout, smokeOutputDir));
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
  }
}

function verifyCodesignTarget(artifact) {
  const result = spawnSync(
    "codesign",
    ["--verify", "--deep", "--strict", "--verbose=2", artifact],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    failures.push(
      `codesign verification failed for ${path.relative(repoRoot, artifact)}: ${result.stderr.trim()}`,
    );
  }
  if (!options.requireMas) {
    verifyDirectSigningAuthority(artifact);
  }
}

function verifyDirectSigningAuthority(artifact) {
  const result = spawnSync("codesign", ["-d", "--verbose=4", artifact], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const details = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    failures.push(
      `unable to inspect Developer ID signing authority for ${path.relative(repoRoot, artifact)}: ${details.trim()}`,
    );
  } else if (!/Authority=Developer ID Application:/.test(details)) {
    failures.push(
      `direct macOS app is not signed by a Developer ID Application certificate: ${path.relative(repoRoot, artifact)}`,
    );
  }
}

function verifyAppMachOBinaries(appPath, mainExecutable) {
  const binaries = new Set([mainExecutable]);
  for (const file of collectBundleFiles(appPath)) {
    if (isMachOBinary(file)) {
      binaries.add(file);
    }
  }
  for (const binary of binaries) {
    verifyMacBinary(binary, { requireImageIo: binary === mainExecutable });
  }
}

function isMachOBinary(file) {
  const result = spawnSync("file", ["-b", file], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result.status === 0 && /Mach-O/.test(result.stdout ?? "");
}

function verifyMacBinary(binary, { requireImageIo = false } = {}) {
  const fileResult = spawnSync("file", ["-b", binary], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const description = `${fileResult.stdout ?? ""}\n${fileResult.stderr ?? ""}`.trim();
  if (fileResult.status !== 0 || !/Mach-O/.test(description)) {
    failures.push(
      `file could not verify a Mach-O binary at ${path.relative(repoRoot, binary)}: ${description || "unknown error"}`,
    );
    return;
  }

  const lipo = spawnSync("lipo", ["-archs", binary], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const architectures = `${lipo.stdout ?? ""}`
    .trim()
    .split(/\s+/)
    .map((architecture) => normalizeMacArchitecture(architecture))
    .filter(Boolean);
  if (lipo.status !== 0 || architectures.length === 0) {
    failures.push(
      `lipo could not inspect ${path.relative(repoRoot, binary)}: ${lipo.stderr.trim() || "unknown error"}`,
    );
    return;
  }
  if (
    expectedArchitectures.length > 0 &&
    (architectures.length !== expectedArchitectures.length ||
      !sameArchitectureSet(architectures, expectedArchitectures))
  ) {
    failures.push(
      `unexpected Mach-O architectures for ${path.relative(repoRoot, binary)}: expected ${expectedArchitectures.join(", ")}, got ${architectures.join(", ")}`,
    );
  }

  const linkedLibraries = spawnSync("otool", ["-L", binary], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const linkage = `${linkedLibraries.stdout ?? ""}\n${linkedLibraries.stderr ?? ""}`.trim();
  if (linkedLibraries.status !== 0) {
    failures.push(
      `otool could not inspect ${path.relative(repoRoot, binary)}: ${linkage || "unknown error"}`,
    );
    return;
  }
  const normalizedLinkage = linkage.toLowerCase();
  for (const forbidden of ["libheif", "libx265"]) {
    if (normalizedLinkage.includes(forbidden)) {
      failures.push(
        `${path.relative(repoRoot, binary)} must not link ${forbidden}; HEIC remains a system ImageIO import path`,
      );
    }
  }
  if (options.requireMas) {
    for (const framework of [
      "osakit.framework",
      "medialibrary.framework",
      "mediaplayer.framework",
      "musickit.framework",
    ]) {
      if (normalizedLinkage.includes(framework)) {
        failures.push(
          `${path.relative(repoRoot, binary)} must not link ${framework}; the MAS build does not access the Apple Music library`,
        );
      }
    }
  }
  if (requireImageIo && !normalizedLinkage.includes("imageio.framework")) {
    failures.push(
      `${path.relative(repoRoot, binary)} must link ImageIO.framework for macOS HEIC import`,
    );
  }
}

function verifyNestedCodeSignatures(appPath) {
  for (const binary of collectBundleFiles(appPath)) {
    if (!isMachOBinary(binary)) {
      continue;
    }
    const result = spawnSync("codesign", ["--verify", "--strict", "--verbose=2", binary], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (result.status !== 0) {
      failures.push(
        `codesign verification failed for nested Mach-O ${path.relative(repoRoot, binary)}: ${result.stderr.trim()}`,
      );
    }
  }
}

function verifyMasAppBundle(appPath, identifier) {
  if (process.platform !== "darwin") {
    failures.push("--require-mas can only be verified on macOS");
    return;
  }

  const profile = path.join(appPath, "Contents", "embedded.provisionprofile");
  if (!existsSync(profile)) {
    failures.push(`missing MAS provisioning profile: ${path.relative(repoRoot, profile)}`);
    return;
  }

  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "imgconvert-mas-check-"));
  try {
    verifyMasSigningAuthority(appPath);
    verifyMasPlists(appPath, profile, identifier, temporaryRoot);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function verifyMasSigningAuthority(appPath) {
  const result = spawnSync("codesign", ["-d", "--verbose=4", appPath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const details = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    failures.push(`unable to inspect MAS signing authority: ${details.trim()}`);
  } else if (!/Authority=(Apple Distribution|3rd Party Mac Developer Application):/.test(details)) {
    failures.push("MAS app is not signed by an Apple Distribution certificate");
  }
}

function verifyMasPlists(appPath, profile, identifier, temporaryRoot) {
  const entitlementsPath = path.join(temporaryRoot, "entitlements.plist");
  const profilePath = path.join(temporaryRoot, "profile.plist");
  const infoPlist = path.join(appPath, "Contents", "Info.plist");
  if (!writeCodesignEntitlements(appPath, entitlementsPath)) return;
  if (!decodeProvisioningProfile(profile, profilePath)) return;

  const teamId = readPlistValue(profilePath, "TeamIdentifier:0");
  const expectedApplicationId = teamId ? `${teamId}.${identifier}` : null;
  requirePlistValue(entitlementsPath, "com.apple.security.app-sandbox", "true");
  // The GPUI MAS app has no web view and must not request outgoing network access.
  requirePlistKeyAbsent(entitlementsPath, "com.apple.security.network.client");
  requirePlistValue(entitlementsPath, "com.apple.security.files.user-selected.read-write", "true");
  requirePlistKeyAbsent(entitlementsPath, "com.apple.security.files.bookmarks.app-scope");
  requirePlistValue(entitlementsPath, "com.apple.developer.team-identifier", teamId);
  requirePlistValue(entitlementsPath, "com.apple.application-identifier", expectedApplicationId);
  requirePlistValue(
    profilePath,
    "Entitlements:com.apple.application-identifier",
    expectedApplicationId,
  );
  if (readPlistValue(entitlementsPath, "com.apple.security.get-task-allow") === "true") {
    failures.push("MAS app must not enable com.apple.security.get-task-allow");
  }
  requirePlistValue(infoPlist, "NSAppleMusicUsageDescription", macosMediaLibraryUsageDescription);
  verifyPrivacyManifest(appPath);
}

function verifyPrivacyManifest(appPath) {
  const manifestPath = path.join(appPath, "Contents", "Resources", macosPrivacyManifest);
  if (!existsSync(manifestPath)) {
    failures.push(`missing privacy manifest: ${path.relative(repoRoot, manifestPath)}`);
    return;
  }
  requirePlistValue(manifestPath, "NSPrivacyTracking", "false");
  requireEmptyPlistArray(manifestPath, "NSPrivacyCollectedDataTypes");
  requirePlistValue(
    manifestPath,
    "NSPrivacyAccessedAPITypes:0:NSPrivacyAccessedAPIType",
    "NSPrivacyAccessedAPICategoryFileTimestamp",
  );
  requirePlistValue(
    manifestPath,
    "NSPrivacyAccessedAPITypes:0:NSPrivacyAccessedAPITypeReasons:0",
    "3B52.1",
  );
}

function writeCodesignEntitlements(appPath, destination) {
  const result = spawnSync("codesign", ["-d", "--entitlements", ":-", appPath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0 || !result.stdout.trim()) {
    failures.push(`unable to read MAS entitlements: ${result.stderr.trim()}`);
    return false;
  }
  writeFileSync(destination, result.stdout);
  return true;
}

function decodeProvisioningProfile(profile, destination) {
  const result = spawnSync("security", ["cms", "-D", "-i", profile, "-o", destination], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0 || !existsSync(destination)) {
    failures.push(`unable to decode MAS provisioning profile: ${result.stderr.trim()}`);
    return false;
  }
  return true;
}

function requirePlistValue(plistPath, key, expected) {
  const value = readPlistValue(plistPath, key);
  if (!expected || value !== expected) {
    failures.push(`unexpected ${key}: ${value ?? "<missing>"}, expected ${expected ?? "<value>"}`);
  }
}

function requirePlistKeyAbsent(plistPath, key) {
  if (readPlistValue(plistPath, key) !== null) {
    failures.push(`unexpected ${key}: this MAS entitlement must be absent`);
  }
}

function requireEmptyPlistArray(plistPath, key) {
  const value = readPlistValue(plistPath, key);
  if (value === null || !value.startsWith("Array")) {
    failures.push(`unexpected ${key}: expected an empty array`);
    return;
  }
  if (readPlistValue(plistPath, `${key}:0`) !== null) {
    failures.push(`unexpected ${key}: ImgConvert must not declare collected data`);
  }
}

function verifyGatekeeper(artifact) {
  if (process.platform !== "darwin") {
    failures.push("--require-notarized can only be verified on macOS");
    return;
  }
  const result = spawnSync(
    "spctl",
    ["--assess", "--type", "open", "--context", "context:primary-signature", "-v", artifact],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    failures.push(
      `Gatekeeper assessment failed for ${path.relative(repoRoot, artifact)}: ${result.stderr.trim()}`,
    );
  }
}

function readPlistValue(plistPath, key) {
  const result = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath], {
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function collectFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.endsWith(".app")) {
      files.push(...collectFiles(entryPath));
    } else if (entry.isDirectory() && entry.name.endsWith(".app")) {
      files.push(entryPath);
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files;
}

// Artifact discovery deliberately treats an .app as one bundle. Internal
// validation must instead descend through nested helper apps/frameworks too.
function collectBundleFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectBundleFiles(entryPath));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files;
}

function resolveExpectedArchitectures() {
  if (options.expectedArchitectures.length > 0) {
    return [...options.expectedArchitectures].sort();
  }
  if (options.target === "universal-apple-darwin") {
    return ["arm64", "x86_64"];
  }
  if (options.target === "aarch64-apple-darwin") {
    return ["arm64"];
  }
  if (options.target === "x86_64-apple-darwin") {
    return ["x86_64"];
  }
  if (process.platform === "darwin") {
    return [normalizeMacArchitecture(process.arch)];
  }
  return [];
}

function normalizeMacArchitecture(value) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  const aliases = {
    arm64: "arm64",
    aarch64: "arm64",
    x64: "x86_64",
    x86_64: "x86_64",
  };
  const architecture = aliases[normalized];
  if (!architecture) {
    fail(`unsupported macOS architecture: ${value}`);
  }
  return architecture;
}

function sameArchitectureSet(left, right) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return (
    leftSet.size === rightSet.size &&
    [...leftSet].every((architecture) => rightSet.has(architecture))
  );
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
