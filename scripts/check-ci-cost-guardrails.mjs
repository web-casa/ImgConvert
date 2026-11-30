// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = path.join(repoRoot, ".github", "workflows");
const failures = [];

const packageJson = readJson(path.join(repoRoot, "package.json"));
const ci = readWorkflow("ci.yml");
const githubReleasePublish = readWorkflow("github-release-publish.yml");
const linuxRelease = readWorkflow("release-linux.yml");
const linuxReleaseAssetsFinalize = readWorkflow("linux-release-assets-finalize.yml");
const updaterRelease = readWorkflow("release-updater.yml");
const gpuiProbe = readWorkflow("gpui-probe.yml");
const gpuiMacosDmg = readWorkflow("gpui-macos-dmg.yml");
const gpuiMacosMas = readWorkflow("gpui-macos-mas.yml");
const gpuiMacosGuiSmoke = readWorkflow("gpui-macos-gui-smoke.yml");
const macosNotarizationFinalize = readWorkflow("macos-notarization-finalize.yml");
const windowsRelease = readWorkflow("windows-release.yml");
const windowsReleaseAssetsFinalize = readWorkflow("windows-release-assets-finalize.yml");
const windowsSmoke = readWorkflow("windows-smoke.yml");
const windowsStoreRelease = readWorkflow("windows-store-release.yml");
const browserExtensionReleaseAssetsFinalize = readWorkflow(
  "browser-extension-release-assets-finalize.yml",
);
const snapStoreMetadata = readWorkflow("snap-store-metadata.yml");
const snapStoreRelease = readWorkflow("snap-store-release.yml");
const pages = readWorkflow("pages.yml");

const allWorkflows = [
  ["ci.yml", ci],
  ["github-release-publish.yml", githubReleasePublish],
  ["release-linux.yml", linuxRelease],
  ["linux-release-assets-finalize.yml", linuxReleaseAssetsFinalize],
  ["release-updater.yml", updaterRelease],
  ["gpui-probe.yml", gpuiProbe],
  ["gpui-macos-dmg.yml", gpuiMacosDmg],
  ["gpui-macos-mas.yml", gpuiMacosMas],
  ["gpui-macos-gui-smoke.yml", gpuiMacosGuiSmoke],
  ["macos-notarization-finalize.yml", macosNotarizationFinalize],
  ["windows-release.yml", windowsRelease],
  ["windows-release-assets-finalize.yml", windowsReleaseAssetsFinalize],
  ["windows-smoke.yml", windowsSmoke],
  ["windows-store-release.yml", windowsStoreRelease],
  ["browser-extension-release-assets-finalize.yml", browserExtensionReleaseAssetsFinalize],
  ["snap-store-metadata.yml", snapStoreMetadata],
  ["snap-store-release.yml", snapStoreRelease],
  ["pages.yml", pages],
];

for (const [name, text] of allWorkflows) {
  checkPublicFreeRunnerPolicy(name, text);
  if (name !== "github-release-publish.yml" && text.includes("--draft=false")) {
    failures.push(
      `${name} must not publish non-draft Releases; only github-release-publish.yml may publish`,
    );
  }
}
for (const name of readdirSync(workflowsDir)
  .filter((entry) => entry.endsWith(".yml"))
  .sort()) {
  checkGitHubActionsAreCommitPinned(name, readWorkflow(name));
}

checkAutomaticLinuxCiWorkflow();
checkUbuntuAptBootstrap();
checkGithubReleasePublishWorkflow();
checkLinuxReleaseWorkflow();
checkLinuxReleaseAssetsFinalizeWorkflow();
checkManualWorkflow("github-release-publish.yml", githubReleasePublish);
checkManualWorkflow("linux-release-assets-finalize.yml", linuxReleaseAssetsFinalize);
checkManualWorkflow("release-updater.yml", updaterRelease);
checkManualWorkflow("gpui-probe.yml", gpuiProbe);
checkManualWorkflow("gpui-macos-dmg.yml", gpuiMacosDmg);
checkManualWorkflow("gpui-macos-mas.yml", gpuiMacosMas);
checkManualWorkflow("gpui-macos-gui-smoke.yml", gpuiMacosGuiSmoke);
checkManualWorkflow("macos-notarization-finalize.yml", macosNotarizationFinalize);
checkManualWorkflow("windows-release-assets-finalize.yml", windowsReleaseAssetsFinalize);
checkManualWorkflow(
  "browser-extension-release-assets-finalize.yml",
  browserExtensionReleaseAssetsFinalize,
);
checkManualWorkflow("windows-smoke.yml", windowsSmoke);
checkManualWorkflow("windows-store-release.yml", windowsStoreRelease);
checkManualWorkflow("snap-store-metadata.yml", snapStoreMetadata);
checkManualWorkflow("snap-store-release.yml", snapStoreRelease);
checkUpdaterReleaseWorkflow();
checkWindowsReleaseWorkflow();
checkWindowsReleaseAssetsFinalizeWorkflow();
checkBrowserExtensionReleaseAssetsFinalizeWorkflow();
checkWindowsSmokeWorkflow();
checkGpuiMacosWorkflows();
checkMacosNotarizationFinalizeWorkflow();
checkStandardPlatformWorkflow(
  "macos-notarization-finalize.yml",
  macosNotarizationFinalize,
  "macOS notarization finalizer",
  "${{ inputs.architecture == 'x64' && 'macos-15-intel' || 'macos-15' }}",
);
checkStandardPlatformWorkflow(
  "windows-release.yml",
  windowsRelease,
  "Windows release matrix",
  "${{ matrix.runner }}",
);
checkStandardPlatformWorkflow(
  "windows-smoke.yml",
  windowsSmoke,
  "Windows matrix",
  "${{ matrix.runner }}",
);
checkWindowsStoreReleaseWorkflow();
checkSnapStoreMetadataWorkflow();
checkSnapStoreReleaseWorkflow();
checkStandardPlatformWorkflow(
  "windows-store-release.yml",
  windowsStoreRelease,
  "Windows Store",
  "${{ matrix.runner }}",
);
checkPagesWorkflow();

if (!packageJson.scripts?.["ci:cost:check"]?.includes("check-ci-cost-guardrails.mjs")) {
  failures.push("package.json must expose ci:cost:check");
}
if (!packageJson.scripts?.["quality:security"]?.includes("ci:cost:check")) {
  failures.push("quality:security must include ci:cost:check");
}

if (failures.length > 0) {
  console.error("CI cost guardrail check failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log("CI cost guardrail check passed (public-repo standard runners only).");

function checkPublicFreeRunnerPolicy(name, text) {
  if (!text.includes("workflow_dispatch:")) {
    failures.push(`${name} must be manually dispatchable`);
  }
  if (hasYamlKeyLine(text, "schedule")) {
    failures.push(`${name} must not use schedule trigger`);
  }
  if (/\bconfirm_paid_runner\b/.test(text) || /\bconfirm_runner\b/.test(text)) {
    failures.push(`${name} must not require a paid-runner confirmation input`);
  }
  if (/\bpaid\b/i.test(text)) {
    failures.push(`${name} must not describe standard public runners as paid`);
  }
  const paidRunnerPattern = /runs-on:\s*[^\n#]*(?:large|xlarge|gpu|64core|32core|16core)/i;
  if (paidRunnerPattern.test(text)) {
    failures.push(`${name} must not use paid larger runner labels`);
  }
  for (const match of text.matchAll(/runs-on:\s*([^\n#]+)/g)) {
    const runner = match[1].trim();
    if (!isAllowedRunner(runner)) {
      failures.push(`${name} uses unsupported GitHub-hosted runner label: ${runner}`);
    }
  }
}

function checkGitHubActionsAreCommitPinned(name, text) {
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const match = line.match(/^\s*(?:-\s+)?uses:\s*([^@\s]+)@([^\s#]+)/u);
    if (!match) {
      continue;
    }
    const [, action, ref] = match;
    if (!/^[a-f0-9]{40}$/iu.test(ref)) {
      failures.push(`${name}:${index + 1} must pin ${action} to a full commit SHA`);
    }
  }
}

function isAllowedRunner(runner) {
  return [
    "ubuntu-24.04",
    "ubuntu-24.04-arm",
    "ubuntu-22.04",
    "ubuntu-22.04-arm",
    "windows-latest",
    "windows-11-arm",
    "macos-15",
    "macos-15-intel",
    "${{ inputs.architecture == 'x64' && 'macos-15-intel' || 'macos-15' }}",
    "${{ matrix.runner }}",
  ].includes(runner);
}

function checkAutomaticLinuxCiWorkflow() {
  requireBooleanInputDefault(ci, "platform_checks", false, "ci.yml");
  requireBooleanInputDefault(ci, "fuzz_corpus", false, "ci.yml");

  for (const trigger of ["push", "pull_request"]) {
    if (!hasYamlKeyLine(ci, trigger)) {
      failures.push(`ci.yml must run automatically on ${trigger}`);
    }
  }
  if (!ci.includes("name: Fuzz Corpus Replay")) {
    failures.push("ci.yml must expose a fuzz corpus replay job");
  }
  for (const marker of [
    "pnpm run architecture:check",
    "pnpm run ci:cost:check",
    "pnpm run release:linux:markets:check",
    "pnpm run release:flatpak:verify",
    "pnpm run release:platform:check",
    "cargo install cargo-deny --version ",
    "cargo install cargo-audit --version ",
    "cargo deny check bans sources advisories licenses",
    "cargo deny --manifest-path apps/gpui/Cargo.toml --config apps/gpui/deny.toml check bans sources advisories licenses",
    "needs.changes.outputs.run_macos_pixels == 'true'",
  ]) {
    if (!ci.includes(marker)) {
      failures.push(`ci.yml security/path-filter guardrail missing: ${marker}`);
    }
  }
  if (!ci.includes("github.event_name != 'workflow_dispatch' || inputs.fuzz_corpus")) {
    failures.push("ci.yml fuzz corpus job must run automatically and stay toggleable on dispatch");
  }
  if (!ci.includes("pnpm run fuzz:ci")) {
    failures.push("ci.yml fuzz corpus job must run pnpm run fuzz:ci");
  }
  const rustCacheCount = [...ci.matchAll(/uses:\s*Swatinem\/rust-cache@[a-f0-9]{40}/giu)].length;
  if (rustCacheCount !== 3) {
    failures.push(
      `ci.yml must cache the fuzz, GPUI shell and GPUI macOS pixel jobs with pinned rust-cache (found ${rustCacheCount})`,
    );
  }
  for (const marker of [
    "shared-key: ubuntu-fuzz-corpus",
    "shared-key: ubuntu-gpui-shell",
    "shared-key: macos-gpui-pixels",
    "fuzz -> target",
    "cache-bin: true",
  ]) {
    if (!ci.includes(marker)) {
      failures.push(`ci.yml Rust cache configuration is missing: ${marker}`);
    }
  }
}

function checkUbuntuAptBootstrap() {
  const bootstrapPath = path.join(repoRoot, "scripts", "ci-install-apt-packages.sh");
  if (!existsSync(bootstrapPath)) {
    failures.push("Ubuntu native dependency bootstrap script is missing");
    return;
  }
  if (process.platform !== "win32" && (statSync(bootstrapPath).mode & 0o111) === 0) {
    failures.push("Ubuntu native dependency bootstrap script must be executable");
  }
  const bootstrap = readFileSync(bootstrapPath, "utf8");
  for (const marker of [
    "update_attempts=3",
    "update_timeout_seconds=180",
    "install_timeout_seconds=600",
    "timeout --kill-after",
    "apt-get update",
    "apt-get install",
    "GITHUB_ACTIONS",
    "RUNNER_ENVIRONMENT",
    "github-hosted",
    "azure.archive.ubuntu.com",
    "archive.ubuntu.com",
    "restore_ubuntu_runner_mirror",
    "restore_status",
  ]) {
    if (!bootstrap.includes(marker)) {
      failures.push(`Ubuntu native dependency bootstrap is missing marker: ${marker}`);
    }
  }
  const invocation = "scripts/ci-install-apt-packages.sh";
  for (const [name, workflow, expectedCount] of [
    ["ci.yml", ci, 3],
    ["release-linux.yml", linuxRelease, 1],
    ["release-updater.yml", updaterRelease, 1],
    ["snap-store-metadata.yml", snapStoreMetadata, 1],
  ]) {
    const invocationCount = workflow.split(invocation).length - 1;
    if (invocationCount !== expectedCount) {
      failures.push(
        `${name} must use the bounded Ubuntu dependency bootstrap ${expectedCount} time(s), found ${invocationCount}`,
      );
    }
    if (workflow.includes("sudo apt-get update")) {
      failures.push(`${name} must not retain unbounded sudo apt-get update commands`);
    }
  }
}

function checkLinuxReleaseWorkflow() {
  requireBooleanInputDefault(linuxRelease, "docker_smoke", false, "release-linux.yml");
  requireBooleanInputDefault(linuxRelease, "build_arm64", true, "release-linux.yml");

  if (!hasYamlKeyLine(linuxRelease, "push") || !linuxRelease.includes('tags: ["v*"]')) {
    failures.push("release-linux.yml must build automatically for v* tags");
  }
  if (!linuxRelease.includes("inputs.build_arm64")) {
    failures.push("release-linux.yml must require build_arm64 on dispatch");
  }
  if (!linuxRelease.includes("ubuntu-22.04-arm")) {
    failures.push("release-linux.yml must keep the free public arm64 runner explicit when enabled");
  }
  if (!linuxRelease.includes("inputs.docker_smoke")) {
    failures.push("release-linux.yml Docker smoke must be gated by docker_smoke input");
  }
  for (const marker of [
    "fetch-depth: 0",
    "persist-credentials: false",
    "github.event_name == 'push'",
    "github.ref_name",
    "verify-release-tag.mjs",
    "IMGCONVERT_RELEASE_TAG",
    "cargo +1.100.1 install cargo-deb --version 3.8.0 --locked",
    "cargo +1.100.1 install cargo-generate-rpm --version 0.21.1 --locked",
    "pnpm run release:linux",
    "pnpm run release:linux:verify",
    "pnpm run release:linux:checksums",
  ]) {
    if (!linuxRelease.includes(marker)) {
      failures.push(`release-linux.yml missing required packaging marker: ${marker}`);
    }
  }
  if (linuxRelease.includes("Gate until GPUI Linux packaging lands")) {
    failures.push("release-linux.yml must not retain the removed Batch 4 placeholder gate");
  }
}

function checkGithubReleasePublishWorkflow() {
  requireStringInput(githubReleasePublish, "release_tag", "github-release-publish.yml");
  requireBooleanInputDefault(githubReleasePublish, "dry_run", true, "github-release-publish.yml");
  for (const marker of [
    "actions: read",
    "contents: write",
    "runs-on: ubuntu-22.04",
    "timeout-minutes: 20",
    "persist-credentials: false",
    "missingReleaseEvidenceWorkflows",
    "publisher must run from the default branch",
    "Release is not a draft",
    "browser-extension/package.json",
    "scripts/verify-github-release-publication.mjs",
    "--source-sha=",
    "--check-snapshot=",
    "if: ${{ inputs.dry_run }}",
    "if: ${{ !inputs.dry_run }}",
    'gh release edit "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --draft=false',
  ]) {
    if (!githubReleasePublish.includes(marker)) {
      failures.push(`github-release-publish.yml missing marker: ${marker}`);
    }
  }
  const publishStepIndex = githubReleasePublish.indexOf("Publish verified complete Release");
  if (publishStepIndex >= 0) {
    const publishStep = githubReleasePublish.slice(publishStepIndex);
    const checkSnapshotIndex = publishStep.indexOf("--check-snapshot=");
    const editIndex = publishStep.indexOf("gh release edit");
    if (checkSnapshotIndex < 0 || editIndex < 0 || checkSnapshotIndex >= editIndex) {
      failures.push("github-release-publish.yml must run --check-snapshot= before gh release edit");
    }
  }
}

function checkLinuxReleaseAssetsFinalizeWorkflow() {
  requireStringInput(
    linuxReleaseAssetsFinalize,
    "source_run_id",
    "linux-release-assets-finalize.yml",
  );
  requireStringInput(
    linuxReleaseAssetsFinalize,
    "release_tag",
    "linux-release-assets-finalize.yml",
  );
  for (const marker of [
    "actions: read",
    "contents: write",
    "runs-on: ubuntu-22.04",
    "timeout-minutes: 20",
    "source run must be triggered by a tag push",
    "source run tag does not match release_tag",
    "finalizer must run from the default branch",
    "release-linux.yml",
    "imgconvert-linux-amd64-release",
    "imgconvert-linux-arm64-release",
    "refusing to attach Linux assets to a non-draft GitHub Release",
    "gh run download",
    "sha256sum --check --strict",
    "github-release-evidence.mjs",
    "imgconvert-release-evidence-linux-",
    "retention-days: 90",
    "append-github-release-assets.mjs",
  ]) {
    if (!linuxReleaseAssetsFinalize.includes(marker)) {
      failures.push(`linux-release-assets-finalize.yml missing marker: ${marker}`);
    }
  }
  if (linuxReleaseAssetsFinalize.includes("gh release upload")) {
    failures.push(
      "linux-release-assets-finalize.yml must use append-github-release-assets.mjs instead of raw gh release upload",
    );
  }
  if (!linuxReleaseAssetsFinalize.includes("persist-credentials: false")) {
    failures.push("linux-release-assets-finalize.yml checkout must not persist GitHub credentials");
  }
  if (linuxReleaseAssetsFinalize.includes("ref: ${{ steps.source.outputs.source_sha }}")) {
    failures.push(
      "linux-release-assets-finalize.yml must not execute code from the source build run",
    );
  }
  if (linuxReleaseAssetsFinalize.includes("git checkout --detach")) {
    failures.push("linux-release-assets-finalize.yml must not execute code from a release tag");
  }
}

function checkManualWorkflow(name, text) {
  for (const trigger of ["push", "pull_request", "pull_request_target"]) {
    if (hasYamlKeyLine(text, trigger)) {
      failures.push(`${name} must remain manual-only`);
    }
  }
}

function checkUpdaterReleaseWorkflow() {
  requireBooleanInputDefault(updaterRelease, "publish_release", false, "release-updater.yml");
  requireBooleanInputDefault(updaterRelease, "prerelease", false, "release-updater.yml");
  if (/\bdraft_release\b/.test(updaterRelease)) {
    failures.push(
      "release-updater.yml must always create a draft Release and must not expose a draft_release override",
    );
  }

  if (!/^permissions:\s*\n\s+contents:\s*read\s*$/mu.test(updaterRelease)) {
    failures.push("release-updater.yml must default to read-only contents permissions");
  }

  const buildJob = workflowJobBody(updaterRelease, "linux-updater");
  const publishJob = workflowJobBody(updaterRelease, "publish-release");
  if (!buildJob) {
    failures.push("release-updater.yml must define the linux-updater build job");
  } else {
    if (!buildJob.includes("persist-credentials: false")) {
      failures.push("release-updater.yml build checkout must not persist GitHub credentials");
    }
    if (buildJob.includes("softprops/action-gh-release")) {
      failures.push("release-updater.yml must not publish from the signing build job");
    }
    for (const marker of [
      "updater release must run from the default branch",
      "source_sha: ${{ steps.verify_tag.outputs.source_sha }}",
      "IMGCONVERT_UPDATER_ENDPOINT:",
      "IMGCONVERT_UPDATER_PUBKEY:",
      "mesa-vulkan-drivers",
      "IMGCONVERT_VULKAN_PROBE_ONLY=1",
      "xvfb-run -a env CI=true",
      "release:aur:verify:docker -- --install-smoke",
      "Cryptographically verify updater signatures",
      "pnpm run release:updater:signature:verify",
    ]) {
      if (!buildJob.includes(marker)) {
        failures.push(`release-updater.yml build job missing required marker: ${marker}`);
      }
    }
    if (buildJob.includes("Gate until GPUI Linux AppImage updater lands")) {
      failures.push("release-updater.yml must not retain the removed Batch 4 placeholder gate");
    }
  }
  if (!publishJob) {
    failures.push("release-updater.yml must publish from a separate publish-release job");
  } else {
    for (const marker of [
      "if: ${{ inputs.publish_release }}",
      "needs: linux-updater",
      "contents: write",
      "ref: ${{ needs.linux-updater.outputs.source_sha }}",
      "verifyRemoteTag",
      "release-assets/target/appimagehub/SHA256SUMS",
      "Re-verify staged updater signature",
      "updater-artifact.txt",
      "tools/updater-signature-verifier/Cargo.toml",
      '--bundle-root="$verifier_dir"',
      "Release asset basename collision",
      "sha256sum --check --strict",
      "RELEASE_REPOSITORY",
      "github-release-evidence.mjs",
      "imgconvert-release-evidence-updater-",
      "retention-days: 90",
      "refresh-github-release-checksums.mjs",
      "--verify",
      'gh release create "$RELEASE_TAG"',
      "--draft --verify-tag",
      "cmp release-publish-assets/SHA256SUMS release-checksum-assets/SHA256SUMS",
    ]) {
      if (!publishJob.includes(marker)) {
        failures.push(`release-updater.yml publish-release job missing marker: ${marker}`);
      }
    }
    if (publishJob.includes("softprops/action-gh-release")) {
      failures.push(
        "release-updater.yml publish-release job must use draft-only gh release create instead of softprops/action-gh-release",
      );
    }
    if (publishJob.includes("TAURI_SIGNING_PRIVATE_KEY")) {
      failures.push(
        "release-updater.yml publish-release job must not receive the updater signing key",
      );
    }
  }
  for (const marker of ["fetch-depth: 0", "verify-release-tag.mjs", "IMGCONVERT_RELEASE_TAG"]) {
    if (!updaterRelease.includes(marker)) {
      failures.push(`release-updater.yml must verify its immutable release tag: ${marker}`);
    }
  }
}

function checkSnapStoreReleaseWorkflow() {
  requireBooleanInputDefault(snapStoreRelease, "build_arm64", true, "snap-store-release.yml");
  requireBooleanInputDefault(snapStoreRelease, "publish_snap", false, "snap-store-release.yml");
  for (const marker of [
    "ref: ${{ inputs.tag }}",
    "fetch-depth: 0",
    "verify-release-tag.mjs",
    "snapcore/action-build@",
    "snapcore/action-publish@",
    "SNAP_STORE_LOGIN",
    "inputs.publish_snap",
    "retention-days: 7",
    "mesa-2404",
    "gpu-2404",
    "IMGCONVERT_VULKAN_PROBE_ONLY=1",
    "IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR=",
    "imgconvert package conversion smoke passed: jpeg,webp,png,avif",
  ]) {
    if (!snapStoreRelease.includes(marker)) {
      failures.push(`snap-store-release.yml missing marker: ${marker}`);
    }
  }
  for (const forbidden of ['test "$code" = 124', "WEBKIT_DISABLE_COMPOSITING_MODE"]) {
    if (snapStoreRelease.includes(forbidden)) {
      failures.push(`snap-store-release.yml must not retain ${forbidden}`);
    }
  }
  if (!snapStoreRelease.includes("ubuntu-24.04-arm")) {
    failures.push("snap-store-release.yml must keep the free public arm64 runner explicit");
  }
}

function checkStandardPlatformWorkflow(name, text, label, runner) {
  if (!text.includes(`runs-on: ${runner}`)) {
    failures.push(`${name} must keep ${label} standard runner explicit`);
  }
}

function checkGpuiMacosWorkflows() {
  if (!/^permissions:\s*\n\s+contents:\s*read\s*$/mu.test(gpuiProbe)) {
    failures.push("gpui-probe.yml must declare top-level read-only contents permissions");
  }
  for (const marker of [
    "APPLE_DIRECT_CERTIFICATE",
    "scripts/package-gpui-macos.sh",
    "Verify trusted workflow ref",
    "git merge-base --is-ancestor",
    "APPLE_API_KEY_PATH: ${{ steps.api_key.outputs.path }}",
    "submit_only:",
    "imgconvert-macos-${{ matrix.arch }}-dmg-pending",
    "imgconvert-macos-${{ matrix.arch }}-notarization-receipt",
  ]) {
    if (!gpuiMacosDmg.includes(marker)) {
      failures.push(`gpui-macos-dmg.yml missing marker: ${marker}`);
    }
  }
  if (gpuiMacosDmg.includes("gh release upload")) {
    failures.push("gpui-macos-dmg.yml must defer release attachment to the notarization finalizer");
  }
  if (gpuiMacosDmg.includes("APPLE_API_KEY_PATH=$key_path")) {
    failures.push("gpui-macos-dmg.yml must not persist APPLE_API_KEY_PATH job-wide in GITHUB_ENV");
  }
  for (const marker of [
    'IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1"',
    'IMGCONVERT_DISABLE_UPDATER: "1"',
    "APPLE_MAS_CERTIFICATE",
    "APPLE_MAS_INSTALLER_CERTIFICATE",
    "IMGCONVERT_MAS_PROVISION_PROFILE_BASE64",
    "scripts/package-gpui-macos.sh",
    "Verify trusted workflow ref",
    "git merge-base --is-ancestor",
    "GPUI_BUILD_NUMBER: ${{ inputs.build_number || github.run_number }}",
    "AuthKey_${APPLE_API_KEY}.p8",
    "API_PRIVATE_KEYS_DIR: ${{ steps.api_key.outputs.dir }}",
  ]) {
    if (!gpuiMacosMas.includes(marker)) {
      failures.push(`gpui-macos-mas.yml missing marker: ${marker}`);
    }
  }
  if (gpuiMacosMas.includes('GPUI_BUILD_NUMBER="${{ inputs.build_number')) {
    failures.push("gpui-macos-mas.yml must not interpolate inputs.build_number into shell run:");
  }
  if (gpuiMacosMas.includes("APPLE_API_KEY_PATH=$key_path")) {
    failures.push("gpui-macos-mas.yml must not persist APPLE_API_KEY_PATH job-wide in GITHUB_ENV");
  }
  if (!updaterRelease.includes("release-publish-assets/latest-v2.json")) {
    failures.push("release-updater.yml must publish GPUI latest-v2.json");
  }
  if (updaterRelease.includes("release-publish-assets/latest.json")) {
    failures.push("release-updater.yml must not overwrite legacy latest.json");
  }
  for (const [name, workflow] of [
    ["github-release-publish.yml", githubReleasePublish],
    ["linux-release-assets-finalize.yml", linuxReleaseAssetsFinalize],
    ["macos-notarization-finalize.yml", macosNotarizationFinalize],
    ["windows-release-assets-finalize.yml", windowsReleaseAssetsFinalize],
    ["release-updater.yml", updaterRelease],
  ]) {
    if (!workflow.includes("github-release-assets-")) {
      failures.push(`${name} must share the per-tag github-release-assets-* concurrency group`);
    }
  }
}

function checkMacosNotarizationFinalizeWorkflow() {
  requireStringInput(macosNotarizationFinalize, "source_run_id", "macos-notarization-finalize.yml");
  for (const marker of [
    "actions: read",
    "contents: write",
    "timeout-minutes: 15",
    "Validate source workflow run",
    "gpui-macos-dmg.yml",
    "source run must use the default branch",
    "finalizer must run from the default branch",
    "persist-credentials: false",
    "gh run download",
    "architecture:",
    "imgconvert-macos-${IMGCONVERT_DMG_ARCH}-dmg-pending",
    "imgconvert-macos-${IMGCONVERT_DMG_ARCH}-notarization-receipt",
    "--finalize",
    "notarization_status == 'Accepted'",
    "imgconvert-macos-${{ inputs.architecture }}-dmg-notarized",
    "gh release view",
    "refusing to attach a DMG to a non-draft GitHub Release",
    "check-macos-bundle-artifacts.mjs",
    "--install-smoke",
    "github-release-evidence.mjs",
    "imgconvert-release-evidence-macos-",
    "retention-days: 90",
    "append-github-release-assets.mjs",
  ]) {
    if (!macosNotarizationFinalize.includes(marker)) {
      failures.push(`macos-notarization-finalize.yml missing marker: ${marker}`);
    }
  }
  if (macosNotarizationFinalize.includes("gh release upload")) {
    failures.push(
      "macos-notarization-finalize.yml must use append-github-release-assets.mjs instead of raw gh release upload",
    );
  }
  if (macosNotarizationFinalize.includes("ref: ${{ steps.source.outputs.head_sha }}")) {
    failures.push("macOS notarization finalizer must not execute code from the source build run");
  }
  if (macosNotarizationFinalize.includes("git checkout --detach")) {
    failures.push("macOS notarization finalizer must not execute code from a release tag");
  }
  if (macosNotarizationFinalize.includes("APPLE_API_KEY_PATH=$key_path")) {
    failures.push("macOS notarization finalizer must not persist the API key path job-wide");
  }
}

function checkWindowsStoreReleaseWorkflow() {
  requireStringInput(windowsStoreRelease, "release_tag", "windows-store-release.yml");
  for (const marker of [
    "ref: ${{ inputs.release_tag }}",
    "fetch-depth: 0",
    "verify-release-tag.mjs",
    "IMGCONVERT_RELEASE_TAG",
    "release:windows:msix:pack",
    "release:windows:msix:smoke",
    'IMGCONVERT_DISABLE_EXTERNAL_CODECS: "1"',
    'IMGCONVERT_DISABLE_UPDATER: "1"',
    "runner: windows-latest",
    "runner: windows-11-arm",
    'python-version: "3.12.10"',
    "nasm-2.16.03-win64.zip",
    "3ee4782247bcb874378d02f7eab4e294a84d3d15f3f6ee2de2f47a46aa7226e6",
    '$cc = "clang-cl"',
    "CC=$cc CXX=$cxx",
    "CFLAGS_aarch64_pc_windows_msvc=$arm64CFlags",
    "-DHAVE_INTRIN_H=1",
    "aarch64-.*-windows-msvc",
    "Verify ARM64-aware Store packaging source",
    "imgconvert-windows-${{ matrix.arch }}-msix-submission",
  ]) {
    if (!windowsStoreRelease.includes(marker)) {
      failures.push(`windows-store-release.yml missing marker: ${marker}`);
    }
  }
}

function checkWindowsReleaseWorkflow() {
  requireBooleanInputDefault(windowsRelease, "build_arm64", true, "windows-release.yml");
  if (!hasYamlKeyLine(windowsRelease, "push") || !windowsRelease.includes('tags: ["v*"]')) {
    failures.push("windows-release.yml must build automatically for v* tags");
  }
  for (const marker of [
    "fetch-depth: 0",
    "persist-credentials: false",
    "verify-release-tag.mjs",
    "windows-latest",
    "windows-11-arm",
    "cargo +1.100.1 install cargo-packager --version 0.11.8 --locked",
    "pnpm run release:windows",
    "pnpm run release:windows:verify",
    "pnpm run release:windows:install-smoke",
    "pnpm run release:windows:checksums",
    "imgconvert-windows-${{ matrix.arch }}-release",
  ]) {
    if (!windowsRelease.includes(marker)) {
      failures.push(`windows-release.yml missing required packaging marker: ${marker}`);
    }
  }
}

function checkWindowsReleaseAssetsFinalizeWorkflow() {
  requireStringInput(
    windowsReleaseAssetsFinalize,
    "source_run_id",
    "windows-release-assets-finalize.yml",
  );
  requireStringInput(
    windowsReleaseAssetsFinalize,
    "release_tag",
    "windows-release-assets-finalize.yml",
  );
  for (const marker of [
    "actions: read",
    "contents: write",
    "runs-on: ubuntu-22.04",
    "timeout-minutes: 20",
    "persist-credentials: false",
    "source run must be triggered by a tag push",
    "source run tag does not match release_tag",
    "finalizer must run from the default branch",
    ".github/workflows/windows-release.yml",
    "imgconvert-windows-${architecture}-release",
    "refusing to attach Windows assets to a non-draft GitHub Release",
    "sha256sum --check --strict SHA256SUMS",
    "scripts/windows-release-assets.mjs",
    "scripts/github-release-evidence.mjs --group=windows",
    "imgconvert-release-evidence-windows-",
    "retention-days: 90",
    "scripts/append-github-release-assets.mjs",
  ]) {
    if (!windowsReleaseAssetsFinalize.includes(marker)) {
      failures.push(`windows-release-assets-finalize.yml missing marker: ${marker}`);
    }
  }
  if (windowsReleaseAssetsFinalize.includes("gh release upload")) {
    failures.push(
      "windows-release-assets-finalize.yml must use append-github-release-assets.mjs instead of raw gh release upload",
    );
  }
}

function checkWindowsSmokeWorkflow() {
  for (const marker of [
    "type: choice",
    "- msi,nsis",
    "- msi",
    "- nsis",
    "Build unsigned Windows direct installers.",
    "SMOKE_BUNDLES: ${{ inputs.bundles }}",
    "SMOKE_INSTALL_SMOKE: ${{ inputs.install_smoke }}",
    "$env:SMOKE_BUNDLES -notin $allowedBundles",
  ]) {
    if (!windowsSmoke.includes(marker)) {
      failures.push(`windows-smoke.yml missing safe direct-build marker: ${marker}`);
    }
  }

  for (const forbidden of [
    "sign_direct",
    "SMOKE_SIGN_DIRECT",
    "WINDOWS_CERTIFICATE_BASE64",
    "WINDOWS_CERTIFICATE_PASSWORD",
    "WINDOWS_CERTIFICATE_SHA1",
    '"--bundles=${{ inputs.bundles }}"',
    '"${{ inputs.install_smoke }}"',
  ]) {
    if (windowsSmoke.includes(forbidden)) {
      failures.push(`windows-smoke.yml must not interpolate ${forbidden} into PowerShell`);
    }
  }
}

function checkBrowserExtensionReleaseAssetsFinalizeWorkflow() {
  requireStringInput(
    browserExtensionReleaseAssetsFinalize,
    "release_tag",
    "browser-extension-release-assets-finalize.yml",
  );
  for (const marker of [
    "contents: write",
    "runs-on: ubuntu-24.04",
    'node-version: "24"',
    "timeout-minutes: 30",
    "persist-credentials: false",
    "github-release-assets-${{ inputs.release_tag }}",
    "cancel-in-progress: false",
    "finalizer must run from the default branch",
    "release tag is not on the default branch",
    "browser-extension/package.json",
    "refusing to attach extension assets to a non-draft GitHub Release",
    "git worktree add --detach",
    "pnpm run extension:check",
    "pnpm run extension:zip",
    "scripts/github-release-evidence.mjs --group=extensions",
    "imgconvert-release-evidence-extensions-",
    "retention-days: 90",
    "scripts/append-github-release-assets.mjs",
  ]) {
    if (!browserExtensionReleaseAssetsFinalize.includes(marker)) {
      failures.push(
        `browser-extension-release-assets-finalize.yml missing required marker: ${marker}`,
      );
    }
  }
  if (browserExtensionReleaseAssetsFinalize.includes("gh release upload")) {
    failures.push(
      "browser-extension-release-assets-finalize.yml must use append-github-release-assets.mjs instead of raw gh release upload",
    );
  }
  if (browserExtensionReleaseAssetsFinalize.includes(".node-version")) {
    failures.push(
      "browser-extension-release-assets-finalize.yml must pin node-version explicitly instead of referencing untracked .node-version",
    );
  }
  if (browserExtensionReleaseAssetsFinalize.includes("git checkout --detach")) {
    failures.push(
      "browser-extension-release-assets-finalize.yml must build in an isolated worktree instead of overwriting the default-branch workspace",
    );
  }
}

function checkSnapStoreMetadataWorkflow() {
  if (!snapStoreMetadata.includes("scripts/ci-install-apt-packages.sh python3-pymacaroons")) {
    failures.push("snap-store-metadata.yml must use the bounded Ubuntu dependency bootstrap");
  }
  if (snapStoreMetadata.includes("sudo apt-get update")) {
    failures.push("snap-store-metadata.yml must not retain an unbounded sudo apt-get update");
  }
}

function checkPagesWorkflow() {
  for (const marker of [
    "github.event.repository.has_pages == true",
    "actions/configure-pages@",
    "actions/upload-pages-artifact@",
    "actions/deploy-pages@",
    "path: pages",
    "name: github-pages",
  ]) {
    if (!pages.includes(marker)) {
      failures.push(`pages.yml missing marker: ${marker}`);
    }
  }
}

function requireBooleanInputDefault(text, inputName, expected, workflowName) {
  const inputBlock = text.match(
    new RegExp(`\\n\\s{6}${escapeRegExp(inputName)}:\\n(?<body>(?:\\s{8}.+\\n)+)`),
  );
  if (!inputBlock?.groups?.body) {
    failures.push(`${workflowName} must define workflow_dispatch input ${inputName}`);
    return;
  }
  if (!/\n\s{8}type:\s*boolean\b/.test(inputBlock.groups.body)) {
    failures.push(`${workflowName} input ${inputName} must be boolean`);
  }
  if (!new RegExp(`\\n\\s{8}default:\\s*${expected}\\b`).test(inputBlock.groups.body)) {
    failures.push(`${workflowName} input ${inputName} must default to ${expected}`);
  }
}

function requireStringInput(text, inputName, workflowName) {
  const inputBlock = text.match(
    new RegExp(`\\n\\s{6}${escapeRegExp(inputName)}:\\n(?<body>(?:\\s{8}.+\\n)+)`),
  );
  if (!inputBlock?.groups?.body) {
    failures.push(`${workflowName} must define workflow_dispatch input ${inputName}`);
    return;
  }
  if (!/\n\s{8}required:\s*true\b/.test(inputBlock.groups.body)) {
    failures.push(`${workflowName} input ${inputName} must be required`);
  }
  if (!/\n\s{8}type:\s*string\b/.test(inputBlock.groups.body)) {
    failures.push(`${workflowName} input ${inputName} must be string`);
  }
  if (/\n\s{8}default\s*:/.test(inputBlock.groups.body)) {
    failures.push(`${workflowName} input ${inputName} must not default to a mutable ref`);
  }
}

function workflowJobBody(text, jobId) {
  const start = `\n  ${jobId}:\n`;
  const startIndex = text.indexOf(start);
  if (startIndex < 0) {
    return "";
  }
  const bodyStart = startIndex + start.length;
  const nextJobOffset = text.slice(bodyStart).search(/\n {2}[A-Za-z0-9_-]+:\n/u);
  return nextJobOffset < 0
    ? text.slice(bodyStart)
    : text.slice(bodyStart, bodyStart + nextJobOffset);
}

function hasYamlKeyLine(text, key) {
  return new RegExp(`^\\s*${escapeRegExp(key)}\\s*:`, "mu").test(text);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readWorkflow(fileName) {
  const filePath = path.join(workflowsDir, fileName);
  if (!existsSync(filePath)) {
    failures.push(`missing workflow: .github/workflows/${fileName}`);
    return "";
  }
  return readFileSync(filePath, "utf8");
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}
