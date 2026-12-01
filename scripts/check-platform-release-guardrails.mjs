// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const options = {
  platforms: ["linux", "macos", "windows"],
  channels: ["direct", "store"],
  requireStoreEnv: false,
};

for (const arg of process.argv.slice(2)) {
  if (arg === "--") {
    continue;
  } else if (arg.startsWith("--platform=")) {
    const value = arg.slice("--platform=".length).toLowerCase();
    options.platforms =
      value === "all"
        ? ["linux", "macos", "windows"]
        : splitOption(value, ["linux", "macos", "windows"]);
  } else if (arg.startsWith("--channel=")) {
    const value = arg.slice("--channel=".length).toLowerCase();
    options.channels =
      value === "all" ? ["direct", "store"] : splitOption(value, ["direct", "store"]);
  } else if (arg === "--require-store-env") {
    options.requireStoreEnv = true;
  } else {
    fail(`unknown argument: ${arg}`);
  }
}

const packageJson = readJson(path.join(repoRoot, "package.json"));
const gpuiWorkspaceCargo = readText(path.join(repoRoot, "apps", "gpui", "Cargo.toml"));
const macosPackagingRoot = path.join(repoRoot, "packaging", "macos");
const brandIconsRoot = path.join(repoRoot, "assets", "brand", "icons");
const macosMasMinimumSystemVersion = "12.0";
const macosPrivacyInfoPlist = "Info.macos.privacy.plist";
const macosPrivacyManifest = "PrivacyInfo.xcprivacy";
const macosMediaLibraryUsageDescription =
  "ImgConvert scans the contents of folders you explicitly select, including a selected folder in your media library, to find image files for the local conversion queue. For example, it can convert album-art images in that folder locally; it does not read Apple Music playback or listening activity.";
const failures = [];

checkCommonBundleMetadata();
checkArchitectureGuardrailWiring();
checkReadmeStatusGuardrails();
checkReleaseReadinessGuardrails();
checkGithubReleaseGateGuardrails();
checkFuzzCorpusGuardrails();
checkGpuiUpdaterGuardrails();
checkFlatpakHeicExtensionGuardrails();
checkFlathubReleaseGuardrails();

if (options.platforms.includes("macos")) {
  checkMacos();
}
if (options.platforms.includes("windows")) {
  checkWindows();
}
if (options.platforms.includes("linux")) {
  checkLinux();
}
if (options.channels.includes("store")) {
  checkStoreCodecGuardrail();
}

if (failures.length > 0) {
  console.error("platform release guardrail check failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log(
  `platform release guardrail check passed (${options.platforms.join(", ")}; ${options.channels.join(", ")}).`,
);

function checkCommonBundleMetadata() {
  const gpuiVersion = cargoWorkspacePackageVersion(gpuiWorkspaceCargo);
  if (gpuiVersion !== packageJson.version) {
    failures.push(
      `apps/gpui/Cargo.toml version ${gpuiVersion ?? "<missing>"} does not match package.json ${packageJson.version}`,
    );
  }
  if (!gpuiWorkspaceCargo.includes('license = "Apache-2.0"')) {
    failures.push("apps/gpui/Cargo.toml license must stay Apache-2.0");
  }
  for (const requiredFile of [
    "LICENSE",
    "NOTICE",
    "deny.toml",
    "apps/gpui/deny.toml",
    "about.toml",
  ]) {
    if (!existsSync(path.join(repoRoot, requiredFile))) {
      failures.push(`required release file is missing: ${requiredFile}`);
    }
  }
  for (const requiredIcon of [
    "icon.icns",
    "icon.ico",
    "icon.png",
    "32x32.png",
    "128x128.png",
    "128x128@2x.png",
  ]) {
    if (!existsSync(path.join(brandIconsRoot, requiredIcon))) {
      failures.push(`shared brand icon is missing: assets/brand/icons/${requiredIcon}`);
    }
  }
}

function checkArchitectureGuardrailWiring() {
  const packageScripts = packageJson.scripts ?? {};
  const architectureScript = readText(
    path.join(repoRoot, "scripts", "check-architecture-guardrails.mjs"),
  );
  if (!packageScripts["architecture:check"]?.includes("check-architecture-guardrails.mjs")) {
    failures.push("package.json must expose architecture:check");
  }
  if (!packageScripts["release:platform:check"]?.includes("architecture:check")) {
    failures.push("release:platform:check must run architecture:check first");
  }
  for (const expected of [
    "checkLicensingAndDependencies",
    "checkCoreFormatBoundary",
    "checkHeicBoundary",
    "checkStoreExternalCodecBoundary",
    "checkExplicitFileAccessBoundary",
    "checkGpuiShellLayering",
  ]) {
    if (!architectureScript.includes(expected)) {
      failures.push(`architecture guardrail script missing marker: ${expected}`);
    }
  }
}

function checkReadmeStatusGuardrails() {
  const packageScripts = packageJson.scripts ?? {};
  if (!packageScripts["docs:check"]?.includes("check-readme-status.mjs")) {
    failures.push("package.json must expose docs:check");
  }
  if (!packageScripts["release:readiness:check"]?.includes("docs:check")) {
    failures.push("release:readiness:check must include docs:check");
  }
}

function checkReleaseReadinessGuardrails() {
  const packageScripts = packageJson.scripts ?? {};
  for (const scriptName of [
    "release:readiness",
    "release:readiness:github",
    "release:readiness:github:ready",
    "release:readiness:all",
    "release:readiness:check",
    "release:tag:check",
  ]) {
    if (!packageScripts[scriptName]) {
      failures.push(`package.json must expose ${scriptName}`);
    }
  }
}

function checkGithubReleaseGateGuardrails() {
  const packageScripts = packageJson.scripts ?? {};
  for (const scriptName of [
    "release:github:checksums:refresh",
    "release:github:append",
    "release:github:evidence",
    "release:github:verify",
    "release:github:publish:verify",
    "release:windows:assets:verify",
  ]) {
    if (!packageScripts[scriptName]) {
      failures.push(`package.json must expose ${scriptName}`);
    }
  }
  for (const requiredFile of [
    ".github/workflows/github-release-publish.yml",
    "scripts/github-release-assets.mjs",
    "scripts/github-release-client.mjs",
    "scripts/github-release-evidence.mjs",
    "scripts/verify-complete-github-release.mjs",
    "scripts/verify-github-release-publication.mjs",
    "scripts/append-github-release-assets.mjs",
    "scripts/refresh-github-release-checksums.mjs",
    "scripts/windows-release-assets.mjs",
    "scripts/read-extension-manifest.mjs",
  ]) {
    if (!existsSync(path.join(repoRoot, requiredFile))) {
      failures.push(`GitHub Release gate file is missing: ${requiredFile}`);
    }
  }
  const assetsContract = readText(path.join(repoRoot, "scripts", "github-release-assets.mjs"));
  for (const marker of [
    "latest-v2.json",
    "linux:",
    "windows:",
    '"macos-x64":',
    '"macos-arm64":',
    "extensions:",
    "updater:",
  ]) {
    if (!assetsContract.includes(marker)) {
      failures.push(`scripts/github-release-assets.mjs missing required matrix marker: ${marker}`);
    }
  }
  if (assetsContract.includes('"latest.json"')) {
    failures.push(
      "scripts/github-release-assets.mjs must require GPUI latest-v2.json, not legacy latest.json",
    );
  }
  const appendScript = readText(path.join(repoRoot, "scripts", "append-github-release-assets.mjs"));
  for (const marker of [
    "resolveDraftRelease",
    "inspectExistingDraftState",
    "verifyChecksumManifestEntries",
    "maxChecksumRetries",
    "assertPreservedAssets",
    "post-upload re-pull mismatch",
  ]) {
    if (!appendScript.includes(marker)) {
      failures.push(`scripts/append-github-release-assets.mjs missing hardening marker: ${marker}`);
    }
  }
  const publishVerifier = readText(
    path.join(repoRoot, "scripts", "verify-github-release-publication.mjs"),
  );
  if (!publishVerifier.includes("resolveDraftRelease")) {
    failures.push(
      "scripts/verify-github-release-publication.mjs must resolve drafts via resolveDraftRelease",
    );
  }
  for (const [label, scriptText] of [
    ["scripts/append-github-release-assets.mjs", appendScript],
    ["scripts/verify-github-release-publication.mjs", publishVerifier],
  ]) {
    if (scriptText.includes("/releases/tags/")) {
      failures.push(`${label} must not query /releases/tags/ for draft releases`);
    }
  }
  const evidenceScript = readText(path.join(repoRoot, "scripts", "github-release-evidence.mjs"));
  if (!evidenceScript.includes("isExpectedRunWorkflowPath")) {
    failures.push(
      "scripts/github-release-evidence.mjs must validate ref-qualified Actions workflow paths",
    );
  }
}

function checkFuzzCorpusGuardrails() {
  const fuzzCargo = readText(path.join(repoRoot, "fuzz", "Cargo.toml"));
  for (const target of [
    "decode_pipeline",
    "convert_pipeline",
    "metadata_semantics",
    "external_codec_manifest",
    "import_scanner",
    "pdf_document",
  ]) {
    if (!fuzzCargo.includes(`name = "${target}"`)) {
      failures.push(`fuzz/Cargo.toml must retain fuzz target ${target}`);
    }
  }
  if (
    !existsSync(
      path.join(repoRoot, "crates", "imgconvert-backend", "examples", "replay_fuzz_corpus.rs"),
    )
  ) {
    failures.push(
      "crates/imgconvert-backend/examples/replay_fuzz_corpus.rs is required for fuzz:smoke",
    );
  }
}

function parseCargoFeaturesSection(tomlText) {
  const features = new Map();
  let inFeatures = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inFeatures = line === "[features]";
      continue;
    }
    if (!inFeatures) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      const items = inner
        ? inner
            .split(",")
            .map((item) => item.trim().replace(/^"(.*)"$/, "$1"))
            .filter(Boolean)
        : [];
      features.set(key, items);
    }
  }
  return features;
}

function checkGpuiUpdaterGuardrails() {
  const shellFeatures = parseCargoFeaturesSection(
    readText(path.join(repoRoot, "apps", "gpui", "crates", "shell", "Cargo.toml")),
  );
  const appSettingsFeatures = parseCargoFeaturesSection(
    readText(path.join(repoRoot, "apps", "gpui", "crates", "app-settings", "Cargo.toml")),
  );
  const appSettingsLib = readText(
    path.join(repoRoot, "apps", "gpui", "crates", "app-settings", "src", "lib.rs"),
  );
  const appSettingsService = readText(
    path.join(repoRoot, "apps", "gpui", "crates", "app-settings", "src", "service.rs"),
  );
  const shellDefault = shellFeatures.get("default");
  const shellUpdater = shellFeatures.get("updater");
  if (
    !Array.isArray(shellDefault) ||
    shellDefault.length !== 0 ||
    !Array.isArray(shellUpdater) ||
    !shellUpdater.includes("imgconvert-gpui-app-settings/updater")
  ) {
    failures.push(
      "apps/gpui/crates/shell/Cargo.toml must fail closed with default = [] and opt-in updater feature",
    );
  }
  const appSettingsDefault = appSettingsFeatures.get("default");
  const appSettingsUpdater = appSettingsFeatures.get("updater");
  if (
    !Array.isArray(appSettingsDefault) ||
    appSettingsDefault.length !== 0 ||
    !Array.isArray(appSettingsUpdater) ||
    appSettingsUpdater.length === 0
  ) {
    failures.push(
      "apps/gpui/crates/app-settings/Cargo.toml must fail closed with default = [] and optional updater feature",
    );
  }
  if (
    !appSettingsLib.includes('option_env!("IMGCONVERT_DISABLE_UPDATER")') &&
    !appSettingsService.includes('option_env!("IMGCONVERT_DISABLE_UPDATER")')
  ) {
    failures.push("GPUI updater must honor compile-time IMGCONVERT_DISABLE_UPDATER");
  }
  const gpuiUpdaterManifest = readText(path.join(repoRoot, "scripts", "gpui-updater-manifest.mjs"));
  if (!gpuiUpdaterManifest.includes("windows: [10, 0, 18362]")) {
    failures.push("scripts/gpui-updater-manifest.mjs must enforce Windows 10.0.18362 minimum");
  }
}

function checkFlatpakHeicExtensionGuardrails() {
  const heicDir = path.join(repoRoot, "packaging", "flatpak", "extensions", "heic");
  for (const file of [
    "io.github.yeagoo.imgconvert.Codecs.Heic.template.yml",
    "imgconvert-codec-heic.template.json",
    "imgconvert-codec-heic.json",
    "README.md",
  ]) {
    if (!existsSync(path.join(heicDir, file))) {
      failures.push(`Flatpak HEIC extension missing file: ${file}`);
    }
  }
}

function checkFlathubReleaseGuardrails() {
  for (const file of [
    "packaging/flatpak/io.github.yeagoo.imgconvert.yml",
    "packaging/flatpak/io.github.yeagoo.imgconvert.desktop",
    "packaging/flatpak/io.github.yeagoo.imgconvert.metainfo.xml",
    "scripts/check-flatpak-manifest.mjs",
    "scripts/check-flathub-metadata.mjs",
  ]) {
    if (!existsSync(path.join(repoRoot, file))) {
      failures.push(`Flathub release guardrail missing file: ${file}`);
    }
  }
}

function checkLinux() {
  const flatpakManifest = readText(
    path.join(repoRoot, "packaging", "flatpak", "io.github.yeagoo.imgconvert.yml"),
  );
  const snapManifest = readText(path.join(repoRoot, "snap", "snapcraft.yaml"));
  if (!flatpakManifest.includes("--manifest-path apps/gpui/Cargo.toml")) {
    failures.push("Flatpak manifest must build apps/gpui");
  }
  if (!snapManifest.includes("--manifest-path apps/gpui/Cargo.toml")) {
    failures.push("Snap manifest must build apps/gpui");
  }
  const desktopEntry = readText(path.join(repoRoot, "packaging", "linux", "ImgConvert.desktop"));
  for (const marker of ["Name=ImgConvert", "Exec=imgconvert", "Comment[zh_CN]="]) {
    if (!desktopEntry.includes(marker)) {
      failures.push(`packaging/linux/ImgConvert.desktop missing marker: ${marker}`);
    }
  }
  if (desktopEntry.includes("MimeType=") || desktopEntry.includes("%F")) {
    failures.push(
      "packaging/linux/ImgConvert.desktop must not advertise file associations before CLI file activation is wired",
    );
  }
  const scrubScript = readText(path.join(repoRoot, "scripts", "scrub-linux-appimage.mjs"));
  if (!scrubScript.includes('"--runtime-file"')) {
    failures.push("scripts/scrub-linux-appimage.mjs must pass a pinned --runtime-file");
  }
  const shellCargo = readText(path.join(repoRoot, "apps", "gpui", "crates", "shell", "Cargo.toml"));
  for (const marker of [
    "[package.metadata.deb]",
    "libvulkan1",
    "libxkbcommon0",
    "libxkbcommon-x11-0",
    "libfontconfig1",
    "libwayland-client0",
    'recommends = "fonts-noto-cjk"',
    "[package.metadata.generate-rpm]",
    "vulkan-loader",
  ]) {
    if (!shellCargo.includes(marker)) {
      failures.push(`apps/gpui/crates/shell/Cargo.toml missing Linux packaging marker: ${marker}`);
    }
  }
  const vulkanProbe = readText(
    path.join(repoRoot, "crates", "imgconvert-platform", "src", "vulkan_probe.rs"),
  );
  if (!vulkanProbe.includes("ash::Entry::load()")) {
    failures.push(
      "crates/imgconvert-platform/src/vulkan_probe.rs must dynamically load Vulkan via ash::Entry::load()",
    );
  }
  const vulkanPreflight = readText(
    path.join(repoRoot, "apps", "gpui", "crates", "shell", "src", "vulkan_preflight.rs"),
  );
  if (!vulkanPreflight.includes("VULKAN_UNAVAILABLE_EXIT_CODE: i32 = 71")) {
    failures.push(
      "apps/gpui/crates/shell/src/vulkan_preflight.rs must retain exit code 71 when Vulkan is unavailable",
    );
  }
  for (const requiredFile of [
    "scripts/linux-packaging-tools.mjs",
    "scripts/package-linux-gpui.mjs",
    "scripts/scrub-linux-appimage.mjs",
    "scripts/release-linux-updater.mjs",
  ]) {
    if (!existsSync(path.join(repoRoot, requiredFile))) {
      failures.push(`Linux packaging script is missing: ${requiredFile}`);
    }
  }
  const linuxCheckScript = readText(
    path.join(repoRoot, "scripts", "check-linux-bundle-artifacts.mjs"),
  );
  if (
    !linuxCheckScript.includes('maxSupportedGlibc = "2.35"') &&
    !linuxCheckScript.includes("2.35")
  ) {
    failures.push("check-linux-bundle-artifacts.mjs must enforce GLIBC 2.35 baseline");
  }
  if (!linuxCheckScript.includes("isForbiddenAppImageLibrary")) {
    failures.push("check-linux-bundle-artifacts.mjs must verify AppImage host-library scrubbing");
  }
  if (!linuxCheckScript.includes("APPIMAGE_BUNDLED_XKB_LIBRARIES")) {
    failures.push(
      "check-linux-bundle-artifacts.mjs must verify bundled XKB runtime libraries inside AppImage",
    );
  }
}

function checkMacos() {
  requireIcnsChunk("ic10", "macOS MAS 512pt@2x");
  checkMacosPrivacyManifest();
  checkMacosReviewSubmissionGuide();
  checkMacosRuntimeGuardrails();
  if (options.channels.includes("direct")) {
    checkMacosDirectConfig();
  }
  if (options.channels.includes("store")) {
    checkMacosStoreConfig();
  }
}

function checkMacosReviewSubmissionGuide() {
  const guide = readText(path.join(repoRoot, "docs", "MAS_APP_REVIEW_SUBMISSION.md"));
  if (!guide) {
    failures.push("docs/MAS_APP_REVIEW_SUBMISSION.md is required for MAS submission");
    return;
  }
  for (const expected of ["Review Notes", "CFBundleVersion", "PrivacyInfo.xcprivacy"]) {
    if (!guide.includes(expected)) {
      failures.push(`MAS submission guide must document ${expected}`);
    }
  }
}

function checkMacosPrivacyManifest() {
  const manifestPath = path.join(macosPackagingRoot, macosPrivacyManifest);
  const manifest = readText(manifestPath);
  if (!manifest) {
    failures.push(`packaging/macos/${macosPrivacyManifest} is required for privacy declarations`);
    return;
  }
  for (const expected of [
    "NSPrivacyTracking",
    "<false/>",
    "NSPrivacyCollectedDataTypes",
    "<array/>",
    "NSPrivacyAccessedAPICategoryFileTimestamp",
    "NSPrivacyAccessedAPITypeReasons",
    "3B52.1",
  ]) {
    if (!manifest.includes(expected)) {
      failures.push(`packaging/macos/${macosPrivacyManifest} must declare ${expected}`);
    }
  }
}

function checkMacosRuntimeGuardrails() {
  const packageScript = readText(path.join(repoRoot, "scripts", "package-gpui-macos.sh"));
  for (const expected of [
    "assets/brand/icons/icon.icns",
    "packaging/macos/PrivacyInfo.xcprivacy",
    "packaging/macos/entitlements.macos.mas.plist",
    "packaging/macos/entitlements.macos.direct.plist",
    `<string>${macosMasMinimumSystemVersion}</string>`,
    "NSAppleMusicUsageDescription",
    macosMediaLibraryUsageDescription,
  ]) {
    if (!packageScript.includes(expected)) {
      failures.push(`scripts/package-gpui-macos.sh missing required marker: ${expected}`);
    }
  }
}

function checkMacosDirectConfig() {
  const entitlements = readEntitlements("entitlements.macos.direct.plist");
  if (!entitlements) {
    return;
  }
  if (entitlements.get("com.apple.security.app-sandbox") === true) {
    failures.push("macOS direct entitlements must not enable App Sandbox");
  }
  checkForbiddenMacosEntitlements(entitlements, "macOS direct entitlements");
  requireMacosMediaLibraryUsageDescription("macOS direct");
}

function checkMacosStoreConfig() {
  const infoPlist = readText(path.join(macosPackagingRoot, macosPrivacyInfoPlist));
  if (!infoPlist.includes("ITSAppUsesNonExemptEncryption") || !infoPlist.includes("<false/>")) {
    failures.push(
      `packaging/macos/${macosPrivacyInfoPlist} must declare no non-exempt encryption for App Store review`,
    );
  }
  requireMacosMediaLibraryUsageDescription("macOS MAS");
  const entitlements = readEntitlements("entitlements.macos.mas.plist");
  if (!entitlements) {
    return;
  }
  requireEntitlement(entitlements, "com.apple.security.app-sandbox", true, "macOS MAS");
  requireEntitlement(
    entitlements,
    "com.apple.security.files.user-selected.read-write",
    true,
    "macOS MAS",
  );
  if (entitlements.has("com.apple.security.network.client")) {
    failures.push(
      "GPUI macOS MAS entitlements must not request com.apple.security.network.client (no WebView IPC)",
    );
  }
  if (entitlements.has("com.apple.security.files.bookmarks.app-scope")) {
    failures.push(
      "macOS MAS entitlements must not include app-scoped bookmarks without bookmark restoration code",
    );
  }
  checkForbiddenMacosEntitlements(entitlements, "macOS MAS entitlements");
}

function requireMacosMediaLibraryUsageDescription(channel) {
  const infoPlist = readText(path.join(macosPackagingRoot, macosPrivacyInfoPlist));
  if (!infoPlist.includes("NSAppleMusicUsageDescription")) {
    failures.push(`${channel} privacy Info.plist must declare NSAppleMusicUsageDescription`);
  }
  if (!infoPlist.includes(macosMediaLibraryUsageDescription)) {
    failures.push(
      `${channel} privacy Info.plist must explain user-selected folder scanning, local conversion, and the album-art example`,
    );
  }
}

function checkWindows() {
  if (options.channels.includes("direct")) {
    checkWindowsDirectDocs();
  }
  if (options.channels.includes("store")) {
    checkWindowsStoreDocs();
  }
}

function checkWindowsDirectDocs() {
  const readme = readText(path.join(repoRoot, "packaging", "windows", "README.md"));
  for (const expected of [
    "intentionally unsigned",
    "merged `SHA256SUMS`",
    "SmartScreen",
    "Microsoft Store is the only trusted signed Windows channel",
    "ba075ad0-d952-596d-89cd-74db50d2c403",
    "cargo-packager 0.11.8",
  ]) {
    if (!readme.includes(expected)) {
      failures.push(`packaging/windows/README.md must document ${expected}`);
    }
  }
  const mainWxs = readText(path.join(repoRoot, "packaging", "windows", "main.wxs"));
  for (const expected of [
    'UpgradeCode="ba075ad0-d952-596d-89cd-74db50d2c403"',
    'InstallScope="perMachine"',
    'InstallerVersion="500"',
    'AllowDowngrades="no"',
    '$(sys.BUILDARCH)="arm64"',
    '$(sys.BUILDARCH)="x64"',
    'DowngradeErrorMessage="!(loc.DowngradeErrorMessage)"',
  ]) {
    if (!mainWxs.includes(expected)) {
      failures.push(`packaging/windows/main.wxs missing required marker: ${expected}`);
    }
  }
  for (const forbidden of ["WVRTINSTALLED", "MicrosoftEdgeWebview2", "EdgeUpdate"]) {
    if (mainWxs.includes(forbidden)) {
      failures.push(
        `packaging/windows/main.wxs must not retain legacy WebView2 marker: ${forbidden}`,
      );
    }
  }
  for (const requiredFile of [
    ".cargo/config.toml",
    "packaging/windows/wix/en-US.wxl",
    "packaging/windows/wix/zh-CN.wxl",
    "packaging/windows/nsis/installer.nsi",
    "scripts/windows-packaging-tools.mjs",
    "scripts/package-windows-gpui.mjs",
    "scripts/check-windows-msi-properties.mjs",
    "scripts/generate-windows-release-checksums.mjs",
  ]) {
    if (!existsSync(path.join(repoRoot, requiredFile))) {
      failures.push(`Windows direct packaging file is missing: ${requiredFile}`);
    }
  }
  const cargoConfig = readText(path.join(repoRoot, ".cargo", "config.toml"));
  for (const expected of [
    "[target.x86_64-pc-windows-msvc]",
    "[target.aarch64-pc-windows-msvc]",
    "target-feature=+crt-static",
  ]) {
    if (!cargoConfig.includes(expected)) {
      failures.push(`.cargo/config.toml missing Windows static CRT marker: ${expected}`);
    }
  }
  const nsisTemplate = readText(
    path.join(repoRoot, "packaging", "windows", "nsis", "installer.nsi"),
  );
  for (const expected of [
    "cargo-packager@cargo-packager-v0.11.8",
    'DeleteRegValue SHCTX "${MANUPRODUCTKEY}" ""',
    'DeleteRegKey /ifempty SHCTX "${MANUPRODUCTKEY}"',
  ]) {
    if (!nsisTemplate.includes(expected)) {
      failures.push(`packaging/windows/nsis/installer.nsi missing required marker: ${expected}`);
    }
  }
  const winTools = readText(path.join(repoRoot, "scripts", "windows-packaging-tools.mjs"));
  for (const expected of ['"nsis", "installer.nsi"', "inspectPeBinary"]) {
    if (!winTools.includes(expected)) {
      failures.push(`scripts/windows-packaging-tools.mjs missing required marker: ${expected}`);
    }
  }
  const winCheck = readText(path.join(repoRoot, "scripts", "check-windows-bundle-artifacts.mjs"));
  if (!winCheck.includes("forbiddenRuntimeDlls")) {
    failures.push(
      "scripts/check-windows-bundle-artifacts.mjs must enforce PE forbiddenRuntimeDlls gate",
    );
  }
}

function checkWindowsStoreDocs() {
  const readme = readText(path.join(repoRoot, "packaging", "windows", "README.md"));
  if (!readme) {
    failures.push("Windows store channel requires packaging/windows/README.md");
    return;
  }
  for (const expected of [
    "MSIX",
    "runFullTrust",
    "Partner Center",
    "IMGCONVERT_DISABLE_EXTERNAL_CODECS=1",
    "IMGCONVERT_DISABLE_UPDATER=1",
    "release:windows:store:check",
    "release:windows:msix:prepare",
    "release:windows:msix:smoke",
  ]) {
    if (!readme.includes(expected)) {
      failures.push(`packaging/windows/README.md must document ${expected}`);
    }
  }
  const msixPrepare = readText(path.join(repoRoot, "scripts", "prepare-windows-msix-release.mjs"));
  for (const expected of ["IMGCONVERT_DISABLE_UPDATER", "WINDOWS_STORE_PROCESSOR_ARCHITECTURE"]) {
    if (!msixPrepare.includes(expected)) {
      failures.push(`prepare-windows-msix-release.mjs must enforce ${expected}`);
    }
  }
  const msixPack = readText(path.join(repoRoot, "scripts", "pack-windows-msix.mjs"));
  for (const expected of [
    "peProcessorArchitecture",
    "MSIX architecture mismatch",
    "inspectPackedMsix",
    '["unpack", "/p", output, "/d", inspectionDir]',
    "packed MSIX Identity",
    "packed MSIX ImgConvert.exe architecture",
    "assertCleanPeRuntimeImports",
    '"assets", "brand", "icons"',
  ]) {
    if (!msixPack.includes(expected)) {
      failures.push(`pack-windows-msix.mjs must verify: ${expected}`);
    }
  }
  if (msixPack.includes('["validate", "/p", output]')) {
    failures.push("pack-windows-msix.mjs must not call unsupported makeappx validate");
  }
  const windowsStoreWorkflow = readText(
    path.join(repoRoot, ".github", "workflows", "windows-store-release.yml"),
  );
  for (const expected of [
    "Verify trusted workflow ref",
    "refs/heads/$env:IMGCONVERT_DEFAULT_BRANCH",
    "Verify GPUI Store release tag",
    'Test-Path "apps/gpui/Cargo.toml"',
  ]) {
    if (!windowsStoreWorkflow.includes(expected)) {
      failures.push(`Windows Store MSIX workflow must enforce GPUI tag safety: ${expected}`);
    }
  }
  const windowsWorkflow = readText(
    path.join(repoRoot, ".github", "workflows", "windows-smoke.yml"),
  );
  if (!windowsWorkflow.includes('IMGCONVERT_DISABLE_UPDATER: "1"')) {
    failures.push("windows-smoke.yml MSIX job must set IMGCONVERT_DISABLE_UPDATER=1");
  }
  const msixTemplate = readText(
    path.join(repoRoot, "packaging", "windows", "msix", "AppxManifest.xml.template"),
  );
  for (const expected of [
    "runFullTrust",
    "Windows.FullTrustApplication",
    "desktop:Extension",
    'MinVersion="10.0.18362.0"',
    '<Resource Language="en-US" />',
    '<Resource Language="zh-Hans" />',
    "{{WINDOWS_STORE_PROCESSOR_ARCHITECTURE}}",
  ]) {
    if (!msixTemplate.includes(expected)) {
      failures.push(`MSIX manifest template must include ${expected}`);
    }
  }
  if (msixTemplate.includes('MinVersion="10.0.17763.0"')) {
    failures.push("MSIX manifest template must not retain legacy MinVersion 10.0.17763.0");
  }
  if (!existsSync(path.join(repoRoot, "packaging", "windows", "msix", "strings.json"))) {
    failures.push("packaging/windows/msix/strings.json is required for multilingual resources.pri");
  }
  const msixSmoke = readText(path.join(repoRoot, "scripts", "smoke-windows-msix.mjs"));
  for (const expected of ["Invoke-CommandInDesktopPackage", "verifyMsixVirtualizationPaths"]) {
    if (!msixSmoke.includes(expected)) {
      failures.push(`scripts/smoke-windows-msix.mjs must verify MSIX virtualization: ${expected}`);
    }
  }
}

function checkStoreCodecGuardrail() {
  const buildRs = readText(path.join(repoRoot, "crates", "imgconvert-platform", "build.rs"));
  const externalCodecs = readText(
    path.join(repoRoot, "crates", "imgconvert-platform", "src", "external_codecs.rs"),
  );

  if (!buildRs.includes("rerun-if-env-changed=IMGCONVERT_DISABLE_EXTERNAL_CODECS")) {
    failures.push(
      "crates/imgconvert-platform/build.rs must rerun when IMGCONVERT_DISABLE_EXTERNAL_CODECS changes",
    );
  }
  if (!externalCodecs.includes('option_env!("IMGCONVERT_DISABLE_EXTERNAL_CODECS")')) {
    failures.push(
      "external_codecs.rs must read IMGCONVERT_DISABLE_EXTERNAL_CODECS at compile time",
    );
  }
  if (options.requireStoreEnv && !truthy(process.env.IMGCONVERT_DISABLE_EXTERNAL_CODECS)) {
    failures.push(
      "store release builds must set IMGCONVERT_DISABLE_EXTERNAL_CODECS=1 so external codec/helper discovery is compiled off",
    );
  }
}

function requireIcnsChunk(chunkType, label) {
  const file = path.join(brandIconsRoot, "icon.icns");
  if (!existsSync(file)) {
    failures.push(`${label} icon is missing: assets/brand/icons/icon.icns`);
    return;
  }
  const chunkTypes = readIcnsChunkTypes(file, "assets/brand/icons/icon.icns", label);
  if (chunkTypes && !chunkTypes.has(chunkType)) {
    failures.push(`${label} icon must include the ${chunkType} ICNS chunk`);
  }
}

function readIcnsChunkTypes(file, icon, label) {
  let data;
  try {
    data = readFileSync(file);
  } catch (error) {
    failures.push(`failed to read ${label} icon ${icon}: ${error.message}`);
    return null;
  }
  if (data.length < 8 || data.toString("ascii", 0, 4) !== "icns") {
    failures.push(`${label} icon is not a valid ICNS file: ${icon}`);
    return null;
  }
  const declaredSize = data.readUInt32BE(4);
  if (declaredSize !== data.length) {
    failures.push(
      `${label} icon has an invalid ICNS size: declared ${declaredSize}, actual ${data.length}`,
    );
    return null;
  }
  const chunkTypes = new Set();
  for (let offset = 8; offset < declaredSize;) {
    if (offset + 8 > declaredSize) {
      failures.push(`${label} icon has a truncated ICNS chunk header: ${icon}`);
      return null;
    }
    const type = data.toString("ascii", offset, offset + 4);
    const size = data.readUInt32BE(offset + 4);
    if (size < 8 || offset + size > declaredSize) {
      failures.push(`${label} icon has an invalid ${type} ICNS chunk: ${icon}`);
      return null;
    }
    chunkTypes.add(type);
    offset += size;
  }
  return chunkTypes;
}

function readEntitlements(fileName) {
  if (!fileName || path.isAbsolute(fileName) || fileName.includes("..")) {
    failures.push(`macOS entitlements path must stay inside packaging/macos: ${fileName}`);
    return null;
  }
  const file = path.join(macosPackagingRoot, fileName);
  const text = readText(file);
  if (!text) {
    failures.push(
      `macOS entitlements file does not exist or is empty: packaging/macos/${fileName}`,
    );
    return null;
  }
  if (!text.includes("<plist") || !text.includes("<dict>")) {
    failures.push(`macOS entitlements file must be a plist dict: packaging/macos/${fileName}`);
    return null;
  }
  return parseBooleanPlist(text);
}

function parseBooleanPlist(text) {
  const values = new Map();
  const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  for (const match of text.matchAll(pattern)) {
    values.set(match[1], match[2] === "true");
  }
  return values;
}

function requireEntitlement(values, key, expected, label) {
  if (values.get(key) !== expected) {
    failures.push(`${label} entitlements must set ${key}=${expected}`);
  }
}

function checkForbiddenMacosEntitlements(values, label) {
  for (const key of [
    "com.apple.security.network.server",
    "com.apple.security.files.all",
    "com.apple.security.temporary-exception.files.absolute-path.read-only",
    "com.apple.security.temporary-exception.files.absolute-path.read-write",
    "com.apple.security.temporary-exception.mach-lookup.global-name",
  ]) {
    if (values.has(key)) {
      failures.push(`${label} must not include broad temporary entitlement ${key}`);
    }
  }
}

function cargoWorkspacePackageVersion(toml) {
  const section = toml.match(/\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? "";
  return section.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1] ?? null;
}

function splitOption(value, allowed) {
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0) {
    fail("option value must not be empty");
  }
  for (const item of items) {
    if (!allowed.includes(item)) {
      fail(`unsupported value: ${item}`);
    }
  }
  return [...new Set(items)];
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function readText(file) {
  if (!existsSync(file)) {
    return "";
  }
  return readFileSync(file, "utf8");
}

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

function fail(message) {
  console.error(`check-platform-release-guardrails: ${message}`);
  process.exit(1);
}
