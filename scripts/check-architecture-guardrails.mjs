// SPDX-License-Identifier: Apache-2.0

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

const packageJson = readJson("package.json");
const coreCargo = readText("crates/imgconvert-core/Cargo.toml");
const workspaceCargo = readText("Cargo.toml");
const rootDenyToml = readText("deny.toml");
const gpuiDenyToml = readText("apps/gpui/deny.toml");
const coreLib = readText("crates/imgconvert-core/src/lib.rs");
const platformCargo = readText("crates/imgconvert-platform/Cargo.toml");
const backendCargo = readText("crates/imgconvert-backend/Cargo.toml");
const backendConvert = readText("crates/imgconvert-backend/src/convert.rs");
const backendImport = readText("crates/imgconvert-backend/src/import.rs");
const externalCodecs = readText("crates/imgconvert-platform/src/external_codecs.rs");
const pdfAdapter = readText("crates/imgconvert-backend/src/pdf.rs");
const platformBuild = readText("crates/imgconvert-platform/build.rs");
const macosSystemCodecs = readText("crates/imgconvert-platform/src/macos_system_codecs.rs");
const windowsSystemCodecs = readText("crates/imgconvert-platform/src/windows_system_codecs.rs");
const flatpakManifest = readText("packaging/flatpak/io.github.yeagoo.imgconvert.yml");
const snapManifest = readText("snap/snapcraft.yaml");
const gpuiMasWorkflow = readText(".github/workflows/gpui-macos-mas.yml");
const coreDependencies = cargoDependencies("crates/imgconvert-core/Cargo.toml");
const platformDependencies = cargoDependencies("crates/imgconvert-platform/Cargo.toml");
const backendDependencies = cargoDependencies("crates/imgconvert-backend/Cargo.toml");
const shellDependencies = cargoDependencies("apps/gpui/crates/shell/Cargo.toml");

checkPackageManager();
checkLicensingAndDependencies();
checkCrateLayering();
checkCoreFormatBoundary();
checkPdfBoundary();
checkBackendErrorSurface();
checkHeicBoundary();
checkStoreExternalCodecBoundary();
checkExplicitFileAccessBoundary();
checkPlatformCheckWiring();
checkGpuiShellLayering();

if (failures.length > 0) {
  console.error("architecture guardrail check failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log("architecture guardrail check passed.");

function checkPackageManager() {
  if (packageJson.license !== "Apache-2.0") {
    failures.push("package.json license must stay Apache-2.0");
  }
  if (!String(packageJson.packageManager ?? "").startsWith("pnpm@")) {
    failures.push("package.json packageManager must stay pinned to pnpm");
  }
  if (!existsSync(path.join(repoRoot, "pnpm-lock.yaml"))) {
    failures.push("pnpm-lock.yaml is required");
  }
  for (const forbiddenLock of ["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock"]) {
    if (existsSync(path.join(repoRoot, forbiddenLock))) {
      failures.push(`do not mix lockfiles; remove ${forbiddenLock}`);
    }
  }
}

function checkLicensingAndDependencies() {
  const legacyShellDir = ["src", "tauri"].join("-");
  if (existsSync(path.join(repoRoot, legacyShellDir))) {
    failures.push(`legacy ${legacyShellDir} directory must not be reintroduced in GPUI-only mode`);
  }
  requireText(coreCargo, 'license = "Apache-2.0"', "imgconvert-core must stay Apache-2.0");
  requireText(platformCargo, 'license = "Apache-2.0"', "imgconvert-platform must stay Apache-2.0");
  requireText(backendCargo, 'license = "Apache-2.0"', "imgconvert-backend must stay Apache-2.0");
  requireText(
    workspaceCargo,
    'exclude = ["apps/gpui", "fuzz", "tools/updater-signature-verifier", "tools/gpui-updater-interop"]',
    "workspace must keep GPUI, fuzz, and standalone tools out of core-only workspace checks",
  );

  const coreDeps = dependencyNames(coreDependencies);
  const desktopDeps = new Set([
    ...dependencyNames(platformDependencies),
    ...dependencyNames(backendDependencies),
    ...dependencyNames(shellDependencies),
  ]);
  const forbiddenMainCrates = [
    "dssim",
    "dssim-core",
    "imagequant",
    "libheif",
    "libheif-sys",
    "ravif",
    "tauri",
    "tauri-plugin-updater",
    "vips",
    "libvips",
    "x265",
    "x265-sys",
  ];
  for (const crateName of forbiddenMainCrates) {
    if (coreDeps.has(crateName) || desktopDeps.has(crateName)) {
      failures.push(`forbidden main dependency found in Cargo manifests: ${crateName}`);
    }
  }

  requireDependencyDefaultFeatures(coreDependencies, "image", false);
  requireDependencyDefaultFeatures(coreDependencies, "resvg", false);
  requireDependencyDefaultFeatures(coreDependencies, "libavif-sys", false);
  requireDependencyFeature(coreDependencies, "libavif-sys", "codec-rav1e");
  requireDependencyFeature(coreDependencies, "libavif-sys", "codec-aom");
  requireDependencyFeature(coreDependencies, "libavif-sys", "codec-dav1d");
  requireDependencyWithoutFeature(coreDependencies, "libavif-sys", "x265");
  requireDependencyDefaultFeatures(coreDependencies, "ssimulacra2", false);
  requireDependencyDefaultFeatures(coreDependencies, "lcms2", false);
  requireDependencyFeature(coreDependencies, "lcms2", "static");
  if (!coreDeps.has("color_quant")) {
    failures.push(
      "core must use color_quant instead of imagequant for experimental PNG quantization",
    );
  }

  const packageDeps = new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
  ]);
  for (const packageName of packageDeps) {
    if (/imagequant|dssim|libheif|x265|libvips|sharp$|@tauri-apps\//i.test(packageName)) {
      failures.push(`forbidden or legacy npm dependency found: ${packageName}`);
    }
  }

  for (const [label, toml] of [
    ["deny.toml", rootDenyToml],
    ["apps/gpui/deny.toml", gpuiDenyToml],
  ]) {
    const allowedLicenses = cargoDenyAllowedLicenses(toml, label);
    for (const forbiddenLicense of ["GPL-2.0", "GPL-3.0", "AGPL-3.0", "LGPL-2.1", "LGPL-3.0"]) {
      if (allowedLicenses.some((license) => license.includes(forbiddenLicense))) {
        failures.push(`${label} must not allow ${forbiddenLicense}`);
      }
    }
    for (const expected of [
      'unknown-registry = "deny"',
      'unknown-git = "deny"',
      'yanked = "deny"',
    ]) {
      requireText(toml, expected, `${label} must include ${expected}`);
    }
  }
}

/// Dependency direction: GPUI shell → backend → platform → core.
function checkCrateLayering() {
  const coreDeps = dependencyNames(coreDependencies);
  const platformDeps = dependencyNames(platformDependencies);
  const backendDeps = dependencyNames(backendDependencies);
  const shellDeps = dependencyNames(shellDependencies);
  const uiCrates = ["tauri", "gpui", "gpui-kit", "gpui-component", "gpui-pre", "gpui-ce"];
  for (const crateName of uiCrates) {
    if (platformDeps.has(crateName)) {
      failures.push(`imgconvert-platform must not depend on UI crate ${crateName}`);
    }
    if (backendDeps.has(crateName)) {
      failures.push(`imgconvert-backend must not depend on UI crate ${crateName}`);
    }
  }
  for (const crateName of ["imgconvert-platform", "imgconvert-backend"]) {
    if (coreDeps.has(crateName)) {
      failures.push(`imgconvert-core must not depend on ${crateName}`);
    }
  }
  if (platformDeps.has("imgconvert-backend")) {
    failures.push("imgconvert-platform must not depend on imgconvert-backend");
  }
  if (!platformDeps.has("imgconvert-core")) {
    failures.push("imgconvert-platform must depend on imgconvert-core");
  }
  if (!backendDeps.has("imgconvert-platform") || !backendDeps.has("imgconvert-core")) {
    failures.push("imgconvert-backend must depend on imgconvert-platform and imgconvert-core");
  }
  if (!shellDeps.has("imgconvert-backend")) {
    failures.push("apps/gpui shell must depend on imgconvert-backend");
  }
  for (const [label, dir] of [
    ["imgconvert-platform", "crates/imgconvert-platform/src"],
    ["imgconvert-backend", "crates/imgconvert-backend/src"],
  ]) {
    const hits = rustFilesUnder(dir).filter((file) => readText(file).includes("tauri::"));
    if (hits.length > 0) {
      failures.push(`${label} must not reference tauri:: (${hits.join(", ")})`);
    }
  }
  requireText(
    workspaceCargo,
    'members = ["crates/imgconvert-core", "crates/imgconvert-platform", "crates/imgconvert-backend"]',
    "workspace must include core, platform and backend crates",
  );
  checkNoLegacyTauriPathReferences();
}

function checkNoLegacyTauriPathReferences() {
  const files = [];
  const walk = (dir, accept) => {
    const fullDir = path.join(repoRoot, dir);
    if (!existsSync(fullDir)) return;
    for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
      const relativePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "target") continue;
        walk(relativePath, accept);
      } else if (accept(entry.name)) {
        files.push(relativePath);
      }
    }
  };
  walk("scripts", (name) => /\.(mjs|cjs|js|ts|mts|sh)$/.test(name));
  walk(".github", (name) => /\.(yml|yaml)$/.test(name));
  walk("packaging", (name) => /\.(yml|yaml|json|sh|spec|desktop|xml|template)$/.test(name));
  walk("snap", (name) => /\.(yml|yaml)$/.test(name));
  const legacyDirToken = ["src", "tauri"].join("-");
  for (const file of files) {
    if (file === "scripts/check-architecture-guardrails.mjs") continue;
    if (readText(file).includes(legacyDirToken)) {
      failures.push(`${file} still references removed ${legacyDirToken} path`);
    }
  }
  const codecHarness = readText("scripts/test-external-codecs-ci.mjs");
  requireText(
    codecHarness,
    '"crates", "imgconvert-platform", "src"',
    "test-external-codecs-ci.mjs must read the codec sources from imgconvert-platform",
  );
}

function checkCoreFormatBoundary() {
  for (const forbidden of ["Format::Heic", "Format::Heif", "Format::Hif"]) {
    if (coreLib.includes(forbidden)) {
      failures.push(`imgconvert-core must not define main HEIC format variant: ${forbidden}`);
    }
  }
  requireText(
    coreLib,
    `READABLE_FORMATS: &[Format] = &[
    Format::Jpeg,
    Format::Png,
    Format::WebP,
    Format::Avif,
    Format::Svg,
    Format::Gif,
    Format::Bmp,
]`,
    "core readable formats must include JPEG/PNG/WebP/AVIF plus SVG/static GIF/BMP",
  );
  requireText(
    coreLib,
    "WRITABLE_FORMATS: &[Format] = &[Format::Jpeg, Format::Png, Format::WebP, Format::Avif]",
    "core writable formats must stay JPEG/PNG/WebP/AVIF only",
  );
  requireText(
    coreLib,
    "LOSSLESS_FORMATS: &[Format] = &[Format::Png, Format::WebP, Format::Avif]",
    "core lossless formats must stay PNG/WebP/AVIF",
  );
}

function checkPdfBoundary() {
  const coreDeps = dependencyNames(coreDependencies);
  const backendDeps = dependencyNames(backendDependencies);
  const outerDeps = new Set([
    ...dependencyNames(platformDependencies),
    ...dependencyNames(shellDependencies),
  ]);
  if (coreDeps.has("hayro") || dependencyNames(platformDependencies).has("hayro")) {
    failures.push("PDF rendering must stay in imgconvert-backend, outside core and platform");
  }
  if (!backendDeps.has("hayro")) {
    failures.push("backend PDF adapter must retain the pure-Rust hayro renderer dependency");
  }
  for (const forbidden of ["pdfium-render", "pdfium-sys", "poppler", "poppler-sys"]) {
    if (coreDeps.has(forbidden) || backendDeps.has(forbidden) || outerDeps.has(forbidden)) {
      failures.push(`PDF conversion must not add a runtime native PDF dependency: ${forbidden}`);
    }
  }
  requireText(
    backendConvert,
    'readable.push("pdf")',
    "PDF must remain a read-only input capability at the backend boundary",
  );
  requireText(
    backendConvert,
    "writable: format_ids(WRITABLE_FORMATS)",
    "PDF must not enter the writable output capability list",
  );
  for (const marker of [
    "MAX_PDF_SOURCE_BYTES",
    "MAX_SELECTED_PDF_PAGES",
    "MAX_PDF_PAGE_RANGE_CHARS",
    "validate_pixel_budget",
    "catch_pdf_unwind",
    "warning_sink",
  ]) {
    requireText(pdfAdapter, marker, `PDF adapter must retain safety marker: ${marker}`);
  }
  for (const marker of [
    "PDF_IMPORT_PROBE_MAX_BYTES",
    "PDF_IMPORT_TOTAL_PROBE_BYTES",
    "read_pdf_file_with_limit",
    "if self.should_stop()",
  ]) {
    requireText(
      backendImport,
      marker,
      `PDF import scanning must retain its bounded/cancellable probe marker: ${marker}`,
    );
  }
}

function checkBackendErrorSurface() {
  for (const marker of ["enum ConversionErrorKind", "fn command_error_for_conversion("]) {
    requireText(
      backendConvert,
      marker,
      `desktop conversion errors must retain their structured boundary: ${marker}`,
    );
  }
  for (const forbidden of [
    "INPUT_FILE_NOT_FOUND_PREFIX",
    "INPUT_PERMISSION_DENIED_PREFIX",
    "OUTPUT_PERMISSION_DENIED_PREFIX",
    "impl From<String> for ConversionError",
    "impl From<&str> for ConversionError",
  ]) {
    if (backendConvert.includes(forbidden)) {
      failures.push(`desktop conversion errors must not restore string inference: ${forbidden}`);
    }
  }
}

function checkHeicBoundary() {
  if (
    !/"heic"\s*\|\s*"heif"\s*=>\s*Err\(ConversionError::new\(\s*ConversionErrorKind::UnsupportedFormat,/su.test(
      backendConvert,
    )
  ) {
    failures.push(
      "backend output parser must reject HEIC/HEIF targets with the structured UnsupportedFormat kind",
    );
  }
  requireText(
    backendConvert,
    "writable: format_ids(WRITABLE_FORMATS)",
    "capabilities writable list must come only from core WRITABLE_FORMATS",
  );
  requireText(
    backendConvert,
    'assert!(!capabilities.writable.contains(&"heic"))',
    "backend tests must guard HEIC as read-only capability",
  );

  for (const [label, source] of [
    ["macOS ImageIO", macosSystemCodecs],
    ["Windows WIC", windowsSystemCodecs],
  ]) {
    requireText(source, "writable: Vec::new()", `${label} HEIC provider must remain read-only`);
    requireText(
      source,
      "provider.writable.is_empty()",
      `${label} tests must assert HEIC provider writable is empty`,
    );
  }

  requireText(
    externalCodecs,
    "if !manifest.writable.is_empty()",
    "external codec manifests must reject writable HEIC providers",
  );
  requireText(
    externalCodecs,
    "manifest_rejects_writable_heic",
    "external codec tests must reject writable HEIC manifests",
  );

  const flatpakHeicManifest = readJson(
    "packaging/flatpak/extensions/heic/imgconvert-codec-heic.json",
  );
  if (!Array.isArray(flatpakHeicManifest.writable) || flatpakHeicManifest.writable.length !== 0) {
    failures.push("Flatpak HEIC extension manifest must stay decode-only with writable: []");
  }
  if (!String(flatpakHeicManifest.license ?? "").startsWith("LGPL-")) {
    failures.push("Flatpak HEIC extension may be LGPL only as a separate extension");
  }
}

function checkStoreExternalCodecBoundary() {
  requireText(
    platformBuild,
    "rerun-if-env-changed=IMGCONVERT_DISABLE_EXTERNAL_CODECS",
    "imgconvert-platform build script must rerun when external codec disable flag changes",
  );
  requireText(
    externalCodecs,
    'option_env!("IMGCONVERT_DISABLE_EXTERNAL_CODECS")',
    "external codec discovery must support compile-time disable for store builds",
  );
  requireText(
    externalCodecs,
    "return flatpak_extension_dirs",
    "disabled external codec discovery must still only allow Flatpak extension dirs",
  );

  const scripts = packageJson.scripts ?? {};
  requireScriptIncludes("release:store-env:check", "--require-store-env");
  requireScriptIncludes("release:macos:store:check", "--require-store-env");
  requireScriptIncludes("release:windows:store:check", "--require-store-env");
  if (!scripts["quality:security"]?.includes("architecture:check")) {
    failures.push("quality:security must include architecture:check");
  }

  requireText(
    gpuiMasWorkflow,
    'IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1"',
    "GPUI Mac App Store workflow must disable external codec helpers",
  );
  requireText(
    gpuiMasWorkflow,
    'IMGCONVERT_DISABLE_UPDATER: "1"',
    "GPUI Mac App Store workflow must disable in-app updater",
  );
  requireText(
    snapManifest,
    "IMGCONVERT_DISABLE_EXTERNAL_CODECS=1",
    "Snap build must disable host external codec helpers",
  );
  requireText(
    snapManifest,
    "IMGCONVERT_DISABLE_UPDATER=1",
    "Snap build must disable in-app updater",
  );
  requireText(
    flatpakManifest,
    'IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1"',
    "Flatpak build env must disable host external codec helpers",
  );
  requireText(
    flatpakManifest,
    "--env=IMGCONVERT_DISABLE_EXTERNAL_CODECS=1",
    "Flatpak runtime env must disable host external codec helpers",
  );
  for (const forbidden of ["libheif", "x265", "heif-convert", "imgconvert-heic-helper"]) {
    if (flatpakManifest.includes(forbidden)) {
      failures.push(`Flatpak main package must not bundle HEIC helper material: ${forbidden}`);
    }
  }
}

function checkExplicitFileAccessBoundary() {
  const access = readText("crates/imgconvert-backend/src/access.rs");
  requireText(access, "pub struct AuthorizedPath", "file access must stay behind AuthorizedPath");
  requireText(access, "pub fn user_selected_paths", "imports must go through user-selected grants");
  requireText(access, "pub fn output_directory", "output dirs must go through access grants");
  requireText(access, "pub fn scoped_path_access", "path use must retain scoped access hook");
  requireText(
    backendImport,
    "scanner.scan(resolved.authorized);",
    "import scanner must consume user-selected path grants",
  );
  requireText(
    backendImport,
    "for rejected in resolved.rejected",
    "import scanner must report rejected user-selected paths",
  );
  requireText(
    backendConvert,
    "access::output_directory(opts.out_dir.as_deref())",
    "conversion output directory must use access grants",
  );
  requireText(
    backendConvert,
    "access::scoped_path_access(input)",
    "conversion input must start scoped access before reading",
  );
}

function checkPlatformCheckWiring() {
  const scripts = packageJson.scripts ?? {};
  if (!scripts["architecture:check"]?.includes("check-architecture-guardrails.mjs")) {
    failures.push("package.json must expose architecture:check");
  }
  if (!scripts["release:platform:check"]?.includes("architecture:check")) {
    failures.push("release:platform:check must run architecture:check first");
  }
  const platformGuardrail = readText("scripts/check-platform-release-guardrails.mjs");
  requireText(
    platformGuardrail,
    "checkArchitectureGuardrailWiring",
    "platform release guardrail must verify architecture guardrail wiring",
  );
}

/// GPUI shell workspace: one UI dependency, exact gpui-kit pin, feature crates
/// that never depend on the shell or on a sibling feature.
function checkGpuiShellLayering() {
  const workspaceManifest = "apps/gpui/Cargo.toml";
  if (!existsSync(path.join(repoRoot, workspaceManifest))) {
    failures.push("apps/gpui/Cargo.toml is required");
    return;
  }
  const workspaceToml = readText(workspaceManifest);
  requireText(
    workspaceToml,
    'gpui-kit = "=0.7.1"',
    "apps/gpui must pin gpui-kit to the exact release line chosen in the migration plan",
  );
  requireText(
    workspaceToml,
    'exclude = ["vendor/gpui-pre", "vendor/gpui-pre-macos", "vendor/gpui-base"]',
    "apps/gpui must exclude all vendored source override crates from workspace members",
  );
  const forbiddenUiCrates = [
    "gpui",
    "gpui-pre",
    "gpui-component",
    "gpui-base",
    "gpui-ce",
    "gpui-unofficial",
    "gpui-fast",
    "gpui_platform",
  ];
  const dependencyToml = workspaceToml
    .split(/(?=^\[)/mu)
    .filter((section) => !section.startsWith("[patch."))
    .join("");
  for (const crateName of forbiddenUiCrates) {
    const direct = new RegExp(`^${crateName.replaceAll("-", "[-_]")}\\s*=`, "mu");
    if (direct.test(dependencyToml)) {
      failures.push(
        `apps/gpui must reach ${crateName} through gpui-kit, not as a direct dependency`,
      );
    }
  }
  try {
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      ["patches/gpui-ime-focus/verify.py"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    failures.push(`GPUI source override verification failed: ${String(error)}`);
  }
  const crates = {
    shared: "apps/gpui/crates/shared/Cargo.toml",
    queue: "apps/gpui/crates/queue/Cargo.toml",
    workflow: "apps/gpui/crates/workflow/Cargo.toml",
    preview: "apps/gpui/crates/preview/Cargo.toml",
    diagnostics: "apps/gpui/crates/diagnostics/Cargo.toml",
    impact: "apps/gpui/crates/impact/Cargo.toml",
    "app-settings": "apps/gpui/crates/app-settings/Cargo.toml",
    shell: "apps/gpui/crates/shell/Cargo.toml",
  };
  const featureCrates = ["queue", "workflow", "preview", "diagnostics", "impact", "app-settings"];
  const featurePackages = featureCrates.map((name) => `imgconvert-gpui-${name}`);
  const deps = Object.fromEntries(
    Object.entries(crates).map(([name, manifest]) => [
      name,
      dependencyNames(cargoDependencies(manifest)),
    ]),
  );
  for (const [name, names] of Object.entries(deps)) {
    for (const crateName of forbiddenUiCrates) {
      if (names.has(crateName)) {
        failures.push(`apps/gpui ${name} must depend on gpui-kit only, not ${crateName}`);
      }
    }
    if (!names.has("gpui-kit")) {
      failures.push(`apps/gpui ${name} must depend on gpui-kit`);
    }
    if (names.has("tauri") || names.has("tauri-app-lib")) {
      failures.push(`apps/gpui ${name} must not depend on Tauri`);
    }
  }
  const shellCrate = "imgconvert-gpui";
  for (const feature of ["shared", ...featureCrates]) {
    if (deps[feature].has(shellCrate)) {
      failures.push(`apps/gpui ${feature} must not depend on the shell crate`);
    }
  }
  if (featurePackages.some((name) => deps.shared.has(name))) {
    failures.push("apps/gpui shared must not depend on a feature crate");
  }
  for (const feature of featureCrates) {
    for (const other of featurePackages) {
      if (other !== `imgconvert-gpui-${feature}` && deps[feature].has(other)) {
        failures.push(
          `apps/gpui feature crates must not depend on each other (${feature} → ${other})`,
        );
      }
    }
  }
}

function rustFilesUnder(relativeDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
      const relativePath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(relativePath);
      else if (entry.name.endsWith(".rs")) files.push(relativePath);
    }
  };
  walk(relativeDir);
  return files;
}

function requireScriptIncludes(scriptName, needle) {
  const script = packageJson.scripts?.[scriptName] ?? "";
  if (!script.includes(needle)) {
    failures.push(`package.json ${scriptName} must include ${needle}`);
  }
}

function cargoDependencies(manifest) {
  const manifestPath = path.join(repoRoot, manifest);
  try {
    const output = execFileSync(
      "cargo",
      ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", manifestPath],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const metadata = JSON.parse(output);
    const packageEntry = metadata.packages?.find(
      (entry) => path.resolve(entry.manifest_path) === path.resolve(manifestPath),
    );
    if (!packageEntry || !Array.isArray(packageEntry.dependencies)) {
      throw new Error("manifest package was not returned by cargo metadata");
    }
    return packageEntry.dependencies;
  } catch (error) {
    failures.push(`failed to parse ${manifest} with cargo metadata: ${String(error)}`);
    return [];
  }
}

function dependencyNames(dependencies) {
  const names = new Set();
  for (const dependency of dependencies) {
    names.add(dependency.name);
    if (dependency.rename) names.add(dependency.rename);
  }
  return names;
}

function cargoDependency(dependencies, name) {
  const normalizedName = name.replaceAll("-", "_");
  return dependencies.find((dependency) => {
    const declaredName = dependency.rename ?? dependency.name;
    return declaredName.replaceAll("-", "_") === normalizedName;
  });
}

function requireDependencyDefaultFeatures(dependencies, name, expected) {
  const dependency = cargoDependency(dependencies, name);
  if (!dependency) {
    failures.push(`missing Cargo dependency: ${name}`);
  } else if (dependency.uses_default_features !== expected) {
    failures.push(`Cargo dependency ${name} uses_default_features must be ${expected}`);
  }
}

function requireDependencyFeature(dependencies, name, feature) {
  const dependency = cargoDependency(dependencies, name);
  if (!dependency) {
    failures.push(`missing Cargo dependency: ${name}`);
  } else if (!dependency.features.includes(feature)) {
    failures.push(`Cargo dependency ${name} must include feature ${feature}`);
  }
}

function requireDependencyWithoutFeature(dependencies, name, feature) {
  const dependency = cargoDependency(dependencies, name);
  if (dependency?.features.includes(feature)) {
    failures.push(`Cargo dependency ${name} must not include feature ${feature}`);
  }
}

function cargoDenyAllowedLicenses(toml, label) {
  const match = toml.match(/allow\s*=\s*\[([\s\S]*?)]/);
  if (!match) {
    failures.push(`${label} must define licenses.allow`);
    return [];
  }
  return [...match[1].matchAll(/"([^"]+)"/g)].map((license) => license[1]);
}

function requireText(text, needle, message) {
  if (!text.includes(needle)) {
    failures.push(message);
  }
}

function readText(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function readJson(relativePath) {
  return JSON.parse(readText(relativePath));
}
