// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  inspectPeBinary,
  sha256FileSync,
  windowsPowerShellEnv,
} from "./windows-packaging-tools.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const isWindows = os.platform() === "win32";
let tmpRoot = null;

const options = {
  profile: "release",
  bundles: ["msi", "nsis"],
  allowNonWindows: false,
  keepInstalled: false,
  upgradeFromMsi: null,
};

export function verifySettingsPathsSmokeReport(report, expectOptions = {}) {
  const failures = [];
  if (!report || report.event !== "settings-paths-smoke") {
    return ["missing settings-paths-smoke JSON event"];
  }
  const requiredStrings = [
    "appDataDir",
    "canonicalAppDataDir",
    "settingsFile",
    "canonicalSettingsFile",
    "preGpuiBackupFile",
    "instanceLockFile",
    "canonicalInstanceLockFile",
    "writeJournalDir",
    "canonicalWriteJournalDir",
  ];
  for (const field of requiredStrings) {
    if (typeof report[field] !== "string" || !report[field].trim()) {
      failures.push(`settings-paths-smoke missing ${field}`);
    }
  }
  if (failures.length > 0) {
    return failures;
  }

  const normalize = (value) =>
    String(value)
      .replace(/^\\\\\?\\/u, "")
      .replaceAll("/", "\\")
      .replace(/[\\]+$/u, "")
      .toLowerCase();

  const expectedParent = normalize(report.canonicalAppDataDir);
  const pathLib = expectedParent.includes("\\") ? path.win32 : path.posix;
  for (const [label, childPath] of [
    ["settingsFile", report.canonicalSettingsFile],
    ["instanceLockFile", report.canonicalInstanceLockFile],
    ["writeJournalDir", report.canonicalWriteJournalDir],
  ]) {
    const parent = normalize(pathLib.dirname(String(childPath).replace(/^\\\\\?\\/u, "")));
    if (parent !== expectedParent) {
      failures.push(
        `split-brain storage domain: ${label} parent (${parent}) differs from appDataDir (${expectedParent})`,
      );
    }
  }
  if (report.preGpuiBackupExists && report.canonicalPreGpuiBackupFile) {
    const backupParent = normalize(
      pathLib.dirname(String(report.canonicalPreGpuiBackupFile).replace(/^\\\\\?\\/u, "")),
    );
    if (backupParent !== expectedParent) {
      failures.push(
        `split-brain storage domain: preGpuiBackupFile parent (${backupParent}) differs from appDataDir (${expectedParent})`,
      );
    }
  }

  if (report.instanceLockAcquired !== true) {
    failures.push("instance.lock could not be acquired inside appDataDir");
  }
  if (report.writeJournalWritable !== true) {
    failures.push("write_journal directory was not writable inside appDataDir");
  }
  if (expectOptions.requirePreGpuiBackup && report.preGpuiBackupExists !== true) {
    failures.push("expected settings.json.pre-gpui backup to exist after first GPUI write");
  }
  if (
    expectOptions.expectedLegacyMarker &&
    report.legacySmokeMarker !== expectOptions.expectedLegacyMarker
  ) {
    failures.push(
      `legacy settings marker lost during migration: expected ${expectOptions.expectedLegacyMarker}, got ${report.legacySmokeMarker ?? "<missing>"}`,
    );
  }
  if (
    expectOptions.expectedQuality !== undefined &&
    report.settingsQuality !== expectOptions.expectedQuality
  ) {
    failures.push(
      `legacy settings quality lost during migration: expected ${expectOptions.expectedQuality}, got ${report.settingsQuality}`,
    );
  }
  if (expectOptions.expectedFormat && report.settingsFormat !== expectOptions.expectedFormat) {
    failures.push(
      `legacy settings format lost during migration: expected ${expectOptions.expectedFormat}, got ${report.settingsFormat}`,
    );
  }
  if (expectOptions.expectedAppDataDir) {
    const expectedDir = normalize(expectOptions.expectedAppDataDir);
    const actualLogical = normalize(report.appDataDir);
    const actualCanonical = normalize(report.canonicalAppDataDir);
    if (actualLogical !== expectedDir && actualCanonical !== expectedDir) {
      failures.push(
        `settings-paths-smoke did not isolate writes into ${expectOptions.expectedAppDataDir} (resolved appDataDir=${report.appDataDir}, canonical=${report.canonicalAppDataDir})`,
      );
    }
  }
  if (expectOptions.requirePlatformAppDataSuffix) {
    const platformDir = normalize(report.platformAppDataDir ?? "");
    const suffix = normalize(expectOptions.requirePlatformAppDataSuffix);
    if (!platformDir || !platformDir.endsWith(suffix)) {
      failures.push(
        `platformAppDataDir (${report.platformAppDataDir ?? "<missing>"}) does not end with ${expectOptions.requirePlatformAppDataSuffix}`,
      );
    }
  }
  return failures;
}

export function buildAddRemoveEntryCountScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$paths = @(",
    "  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
    ")",
    "$entries = @(Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'ImgConvert' })",
    "$entries.Count",
  ].join("\n");
}

export function decodeMsiLogBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return "";
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  let nulCount = 0;
  const sampleLen = Math.min(buffer.length, 512);
  for (let i = 1; i < sampleLen; i += 2) {
    if (buffer[i] === 0) nulCount += 1;
  }
  if (sampleLen >= 4 && nulCount > sampleLen / 4) {
    return buffer.toString("utf16le");
  }
  return buffer.toString("utf8");
}

export function summarizeMsiFailureLog(logText) {
  const lines = String(logText ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return "";
  }
  const highlighted = lines.filter((line) =>
    /Error \d+|Return value 3|MainEngineThread|LaunchConditions|WriteRegistryValues|Installation success or error status|Product: .* -- Error/iu.test(
      line,
    ),
  );
  const sections = [];
  if (highlighted.length > 0) {
    sections.push(`MSI error lines:\n${highlighted.slice(-30).join("\n")}`);
  }
  sections.push(`MSI log tail:\n${lines.slice(-25).join("\n")}`);
  return sections.join("\n\n");
}

export function verifyMsiDowngradeBlocked({ status, error, logText }) {
  const failures = [];
  if (error) {
    failures.push(`msiexec downgrade probe failed to start: ${error.message ?? String(error)}`);
    return failures;
  }
  if (status === 0) {
    failures.push(
      "MSI downgrade to baseline installer unexpectedly succeeded (downgrade guard failed)",
    );
    return failures;
  }
  if (status !== 1603) {
    failures.push(
      `MSI downgrade probe exited with ${status} instead of expected Windows Installer fatal guard code 1603`,
    );
  }
  const text = String(logText ?? "");
  const guardMatched =
    /WIX_DOWNGRADE_DETECTED/iu.test(text) ||
    /A newer version of ImgConvert is already installed/iu.test(text) ||
    /已安装(?:更高|更新)版本的\s*ImgConvert/iu.test(text) ||
    (/INSTALLED_VERSION_RANK/iu.test(text) && /LaunchConditions/iu.test(text));
  if (!guardMatched) {
    failures.push(
      "MSI downgrade log does not contain downgrade-guard evidence (expected WIX_DOWNGRADE_DETECTED, DowngradeErrorMessage, or LaunchConditions INSTALLED_VERSION_RANK)",
    );
  }
  return failures;
}

async function main() {
  for (const arg of process.argv.slice(2)) {
    if (arg === "--") {
      continue;
    } else if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length);
    } else if (arg.startsWith("--bundles=")) {
      options.bundles = parseBundles(arg.slice("--bundles=".length));
    } else if (arg.startsWith("--upgrade-from-msi=")) {
      const value = arg.slice("--upgrade-from-msi=".length).trim();
      if (!value) fail("--upgrade-from-msi requires a path");
      options.upgradeFromMsi = path.resolve(repoRoot, value);
    } else if (arg === "--allow-non-windows") {
      options.allowNonWindows = true;
    } else if (arg === "--keep-installed") {
      options.keepInstalled = true;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (!isWindows && !options.allowNonWindows) {
    fail(
      "Windows installer install smoke must run on Windows. Pass --allow-non-windows only for preflight.",
    );
  }
  if (!["debug", "release"].includes(options.profile)) {
    fail(`unsupported profile: ${options.profile}`);
  }
  for (const bundle of options.bundles) {
    if (!["msi", "nsis"].includes(bundle)) {
      fail(`unsupported Windows bundle: ${bundle}`);
    }
  }

  const artifacts = collectWindowsArtifacts(options.profile, options.bundles);
  if (artifacts.length === 0) {
    fail("no Windows installers found for install smoke");
  }

  if (!isWindows) {
    for (const artifact of artifacts) {
      console.log(
        `preflight artifact ${path.relative(repoRoot, artifact)} (${statSync(artifact).size} bytes)`,
      );
    }
    return;
  }

  tmpRoot = mkdtempSync(path.join(os.tmpdir(), "imgconvert-windows-install-smoke-"));

  for (const artifact of artifacts) {
    if (artifact.toLowerCase().endsWith(".exe")) {
      await smokeNsisInstaller(artifact);
    } else if (artifact.toLowerCase().endsWith(".msi")) {
      smokeMsiInstaller(artifact);
    }
  }

  if (options.upgradeFromMsi) {
    const primaryMsi =
      artifacts.find((file) => /_en-US\.msi$/iu.test(file)) ??
      artifacts.find((file) => file.toLowerCase().endsWith(".msi"));
    if (!primaryMsi) {
      fail("--upgrade-from-msi requires at least one built .msi artifact");
    }
    smokeMsiUpgradeInPlace(options.upgradeFromMsi, primaryMsi);
  }

  if (!options.keepInstalled) {
    await removeTemporaryRoot(tmpRoot);
  }

  console.log(`Windows installer install smoke completed (${artifacts.length} artifact(s)).`);
}

async function removeTemporaryRoot(directory) {
  // NSIS can leave a short-lived handle behind after its uninstaller exits.
  // The promise API schedules retry delays for Windows EPERM/EBUSY cleanup.
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function smokeNsisInstaller(installer) {
  // Keep this intentionally non-ASCII and space-containing. NSIS receives the
  // install directory as a command-line argument, and the app then runs from
  // it, so this catches a common Windows packaging/path regression.
  const installDir = path.join(requiredTmpRoot(), "中文 路径", "ImgConvert");
  // NSIS requires /D= to be the final, unquoted argument even when the path
  // contains spaces. Node otherwise quotes that argument on Windows, causing
  // the installer to silently ignore the requested directory. The directory
  // is generated by this smoke test, never supplied by an untrusted caller.
  run(installer, ["/S", `/D=${installDir}`], `install NSIS ${path.basename(installer)}`, {
    windowsVerbatimArguments: true,
  });
  const executable = findInstalledExecutable([installDir]);
  verifyInstalledExecutableArchitecture(executable, "NSIS");
  verifyNsisRecordedInstallLocation(installDir);
  runInstalledSmoke(executable, "nsis");
  runInstalledSettingsPathsSmoke(executable, "nsis");
  if (!options.keepInstalled) {
    const uninstaller = findUninstaller(installDir);
    if (!uninstaller) {
      fail(`NSIS uninstaller was not found under ${installDir}`);
    }
    seedNsisSiblingRegistrySentinel();
    run(uninstaller, ["/S"], "uninstall NSIS smoke package");
    await waitForNoInstalledExecutable([installDir], "NSIS uninstall");
    await waitForNsisClearedInstallLocation();
  }
}

function smokeMsiInstaller(installer) {
  const roots = standardInstallRoots();
  assertNoInstalledExecutable(roots, "MSI install preflight");
  const log = path.join(requiredTmpRoot(), `msi-install-${path.basename(installer)}.log`);
  run(
    "msiexec.exe",
    ["/i", installer, "/qn", "/norestart", "/L*v", log],
    `install MSI ${path.basename(installer)}`,
    { msiLogPath: log },
  );
  const executable = findInstalledExecutable(roots);
  verifyInstalledExecutableArchitecture(executable, "MSI");
  assertSingleAddRemoveEntry("MSI install");
  runInstalledSmoke(executable, "msi");
  runInstalledSettingsPathsSmoke(executable, `msi-${path.basename(installer)}`);
  if (!options.keepInstalled) {
    const uninstallLog = path.join(
      requiredTmpRoot(),
      `msi-uninstall-${path.basename(installer)}.log`,
    );
    run(
      "msiexec.exe",
      ["/x", installer, "/qn", "/norestart", "/L*v", uninstallLog],
      "uninstall MSI smoke package",
      { msiLogPath: uninstallLog },
    );
    assertNoInstalledExecutable(roots, "MSI uninstall");
  }
}

function smokeMsiUpgradeInPlace(oldMsi, newMsi) {
  if (!existsSync(oldMsi) || statSync(oldMsi).size <= 0) {
    fail(`baseline MSI for upgrade-in-place smoke is missing: ${oldMsi}`);
  }
  const roots = standardInstallRoots();
  assertNoInstalledExecutable(roots, "MSI upgrade-in-place preflight");

  const appDataDir = path.join(process.env.APPDATA ?? "", "com.ivmm.imgconvert");
  const settingsFile = path.join(appDataDir, "settings.json");
  if (!process.env.APPDATA?.trim()) {
    fail("APPDATA environment variable is required for MSI upgrade-in-place smoke");
  }
  if (existsSync(appDataDir)) {
    fail(
      `refusing to run MSI upgrade-in-place smoke when ${appDataDir} already exists (clean profile required so existing user state or pending-write journals are never modified or deleted)`,
    );
  }
  let createdAppDataDir = false;

  try {
    mkdirSync(appDataDir, { recursive: true });
    createdAppDataDir = true;
    writeFileSync(
      settingsFile,
      `${JSON.stringify(
        {
          settings: { format: "webp", quality: 77 },
          legacySmokeMarker: "v0.3.1-upgrade-smoke",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const oldLog = path.join(requiredTmpRoot(), "msi-upgrade-baseline.log");
    const newLog = path.join(requiredTmpRoot(), "msi-upgrade-target.log");
    const downgradeLog = path.join(requiredTmpRoot(), "msi-downgrade-block.log");

    run(
      "msiexec.exe",
      ["/i", oldMsi, "/qn", "/norestart", "/L*v", oldLog],
      `install baseline MSI ${path.basename(oldMsi)}`,
      { msiLogPath: oldLog },
    );
    assertSingleAddRemoveEntry("baseline MSI install");

    run(
      "msiexec.exe",
      ["/i", newMsi, "/qn", "/norestart", "/L*v", newLog],
      `upgrade in place to ${path.basename(newMsi)}`,
      { msiLogPath: newLog },
    );
    const executable = findInstalledExecutable(roots);
    verifyInstalledExecutableArchitecture(executable, "MSI upgraded");
    assertSingleAddRemoveEntry(
      "MSI upgrade-in-place (must not leave duplicate Add/Remove entries)",
    );

    const report = invokeSettingsPathsSmoke(executable, { seedLegacy: false });
    const failures = verifySettingsPathsSmokeReport(report, {
      requirePreGpuiBackup: true,
      expectedLegacyMarker: "v0.3.1-upgrade-smoke",
      expectedFormat: "webp",
      expectedQuality: 77,
      expectedAppDataDir: appDataDir,
    });
    if (failures.length > 0) {
      fail(`MSI upgrade-in-place settings migration failed:\n- ${failures.join("\n- ")}`);
    }
    console.log(
      "verified v0.3.1 -> GPUI upgrade-in-place settings preservation and .pre-gpui backup.",
    );

    // Downgrading back to the older MSI must be rejected by MajorUpgrade / VersionRank guard.
    const downgrade = spawnSync(
      "msiexec.exe",
      ["/i", oldMsi, "/qn", "/norestart", "/L*v", downgradeLog],
      { cwd: repoRoot, stdio: "inherit" },
    );
    const downgradeLogText = existsSync(downgradeLog)
      ? decodeMsiLogBuffer(readFileSync(downgradeLog))
      : "";
    const downgradeFailures = verifyMsiDowngradeBlocked({
      status: downgrade.status,
      error: downgrade.error,
      logText: downgradeLogText,
    });
    if (downgradeFailures.length > 0) {
      fail(`MSI downgrade guard verification failed:\n- ${downgradeFailures.join("\n- ")}`);
    }
    console.log(
      `verified MSI downgrade block (msiexec exited with ${downgrade.status} with downgrade-guard log evidence).`,
    );
  } finally {
    if (!options.keepInstalled) {
      run("msiexec.exe", ["/x", newMsi, "/qn", "/norestart"], "uninstall upgraded MSI", {
        allowFailure: true,
      });
      if (createdAppDataDir) {
        rmSync(appDataDir, { recursive: true, force: true });
      }
    }
  }
}

function assertSingleAddRemoveEntry(label) {
  const script = buildAddRemoveEntryCountScript();
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      cwd: repoRoot,
      env: windowsPowerShellEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error || result.status !== 0) {
    fail(`${label}: failed to query Add/Remove Programs uninstall entries`);
  }
  const count = Number.parseInt(result.stdout.trim().split(/\r?\n/u).pop()?.trim() ?? "", 10);
  if (count !== 1) {
    fail(`${label}: expected exactly 1 Add/Remove Programs entry for ImgConvert, found ${count}`);
  }
  console.log(`verified ${label}: exactly 1 Add/Remove Programs entry.`);
}

function invokeSettingsPathsSmoke(executable, { seedLegacy = true, envOverride = {} } = {}) {
  const result = spawnSync(executable, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...envOverride,
      IMGCONVERT_SETTINGS_PATHS_SMOKE: "1",
      ...(seedLegacy ? { IMGCONVERT_SETTINGS_PATHS_SMOKE_SEED_LEGACY: "1" } : {}),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) {
    fail(
      `settings-paths-smoke failed (exit ${result.status ?? "error"}): ${(result.stderr || result.stdout || result.error?.message || "").trim()}`,
    );
  }
  const jsonLine = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.startsWith("{") && line.includes('"settings-paths-smoke"'));
  if (!jsonLine) {
    fail(`settings-paths-smoke produced no JSON report:\n${result.stdout}`);
  }
  return JSON.parse(jsonLine);
}

function runInstalledSettingsPathsSmoke(executable, label) {
  const isolatedAppData = path.join(requiredTmpRoot(), `appdata-${label}`);
  mkdirSync(isolatedAppData, { recursive: true });
  const report = invokeSettingsPathsSmoke(executable, {
    seedLegacy: true,
    envOverride: { IMGCONVERT_SETTINGS_PATHS_SMOKE_DIR: isolatedAppData },
  });
  const failures = verifySettingsPathsSmokeReport(report, {
    requirePreGpuiBackup: true,
    expectedLegacyMarker: "v0.3.1-seed",
    expectedFormat: "webp",
    expectedQuality: 77,
    expectedAppDataDir: isolatedAppData,
    requirePlatformAppDataSuffix: "com.ivmm.imgconvert",
  });
  if (failures.length > 0) {
    fail(`installed ${label} settings paths smoke failed:\n- ${failures.join("\n- ")}`);
  }
  console.log(
    `verified ${label} isolated settings/backup/lock/journal paths (${report.appDataDir}; platform default=${report.platformAppDataDir}).`,
  );
}

function runInstalledSmoke(executable, label) {
  run(executable, [], `installed ${label} package conversion smoke`, {
    env: {
      IMGCONVERT_PACKAGE_CONVERT_SMOKE: "1",
      IMGCONVERT_PACKAGE_CONVERT_SMOKE_FORMATS: "jpeg,webp,png,avif",
      IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR: path.join(requiredTmpRoot(), `${label} 转换 输出`),
    },
  });
}

function findInstalledExecutable(roots) {
  const candidates = installedExecutables(roots).sort((a, b) => b.length - a.length);
  if (!candidates[0]) {
    fail(`installed ImgConvert.exe was not found under: ${roots.filter(Boolean).join(", ")}`);
  }
  return candidates[0];
}

function assertNoInstalledExecutable(roots, label) {
  const candidates = installedExecutables(roots);
  if (candidates.length > 0) {
    fail(
      `${label} found an existing ImgConvert.exe and refuses to overwrite or leave it behind: ${candidates.join(", ")}`,
    );
  }
}

async function waitForNoInstalledExecutable(roots, label) {
  // Without NSIS's `_?=` argument, the launched uninstaller starts a child
  // process from a temporary directory and the original process returns
  // immediately. Wait for that documented handoff to finish before asserting
  // removal, rather than treating the parent process exit as completion.
  const timeoutMs = 15_000;
  const retryDelayMs = 100;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (installedExecutables(roots).length === 0) {
      console.log(`${label} completed after NSIS child-process handoff.`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  assertNoInstalledExecutable(roots, label);
}

function installedExecutables(roots) {
  return roots
    .filter(Boolean)
    .flatMap((root) => collectFiles(root))
    .filter((file) => path.basename(file).toLowerCase() === "imgconvert.exe");
}

function verifyInstalledExecutableArchitecture(executable, label) {
  const expected = expectedWindowsArchitecture();
  const peInfo = inspectPeBinary(executable, `${label} ${path.basename(executable)}`);
  if (peInfo.arch !== expected) {
    fail(`${label} installed ImgConvert.exe has architecture ${peInfo.arch}, expected ${expected}`);
  }
  const installDir = path.dirname(executable);
  const deployedPeFiles = collectFiles(installDir).filter((file) => /\.(?:exe|dll)$/iu.test(file));
  for (const peFile of deployedPeFiles) {
    const info = inspectPeBinary(peFile, `${label} deployed ${path.basename(peFile)}`);
    if (info.forbiddenRuntimeDlls.length > 0) {
      fail(
        `${label} deployed ${path.relative(installDir, peFile)} imports forbidden dynamic MSVC/debug CRT DLL(s): ${info.forbiddenRuntimeDlls.join(", ")}`,
      );
    }
  }
  const builtCandidate = [
    path.join(cargoTargetRoot(), options.profile, "ImgConvert.exe"),
    path.join(cargoTargetRoot(), options.profile, "imgconvert-gpui.exe"),
  ].find((candidate) => existsSync(candidate));
  if (builtCandidate) {
    const builtSha = sha256FileSync(builtCandidate);
    const installedSha = sha256FileSync(executable);
    if (installedSha !== builtSha) {
      fail(
        `${label} installed ImgConvert.exe SHA-256 (${installedSha}) does not match built executable (${builtSha})`,
      );
    }
  }
  console.log(
    `verified ${label} installed ImgConvert.exe architecture (${peInfo.arch}), SHA-256 integrity, and ${deployedPeFiles.length} deployed PE file(s) with zero forbidden CRT DLLs.`,
  );
}

function verifyNsisRecordedInstallLocation(installDir) {
  const registryKey = "Registry::HKEY_CURRENT_USER\\Software\\ImgConvert contributors\\ImgConvert";
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$value = (Get-Item -LiteralPath '${registryKey}').GetValue('')`,
    "if ([string]::IsNullOrWhiteSpace($value)) { throw 'missing default registry value' }",
    // PowerShell's redirected console encoding varies between Windows runner
    // images. Return the UTF-16 registry string as ASCII-only Base64 so the
    // non-ASCII test path remains an exact assertion rather than becoming `?`.
    "[Console]::Write([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([string]$value)))",
  ].join("; ");
  const result = spawnSync(
    "pwsh.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true },
  );
  if (result.error || result.status !== 0) {
    fail("NSIS install did not record its current-user install location");
  }
  const encoded = String(result.stdout ?? "").trim();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    fail("NSIS install location registry check returned invalid Base64");
  }
  const encodedBytes = Buffer.from(encoded, "base64");
  if (encodedBytes.length === 0 || encodedBytes.length % 2 !== 0) {
    fail("NSIS install location registry check returned invalid UTF-16 data");
  }
  const recorded = encodedBytes.toString("utf16le");
  if (normalizeWindowsPath(recorded) !== normalizeWindowsPath(installDir)) {
    fail(`NSIS recorded install location differs from custom path: ${recorded}`);
  }
  console.log("verified NSIS current-user install location registry entry.");
}

export function buildNsisRegistryCleanupCheckScript() {
  const registryKey = "Registry::HKEY_CURRENT_USER\\Software\\ImgConvert contributors\\ImgConvert";
  return [
    "$ErrorActionPreference = 'Stop'",
    `$key = Get-Item -LiteralPath '${registryKey}' -ErrorAction SilentlyContinue`,
    "if ($null -eq $key) { 'MISSING_KEY'; exit 0 }",
    "$defaultVal = $key.GetValue('')",
    "$sentinelVal = $key.GetValue('ImgConvertSmokeSentinel')",
    "if (-not [string]::IsNullOrWhiteSpace([string]$defaultVal)) { Write-Output ('STALE_DEFAULT:' + $defaultVal); exit 0 }",
    "if ([string]$sentinelVal -ne 'keep') { Write-Output ('MISSING_SENTINEL:' + $sentinelVal); exit 0 }",
    "Write-Output 'CLEAN_AND_PRESERVED'",
  ].join("\n");
}

function seedNsisSiblingRegistrySentinel() {
  const registryKey = "Registry::HKEY_CURRENT_USER\\Software\\ImgConvert contributors\\ImgConvert";
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `New-ItemProperty -LiteralPath '${registryKey}' -Name 'ImgConvertSmokeSentinel' -Value 'keep' -PropertyType String -Force | Out-Null`,
  ].join("; ");
  const result = spawnSync(
    "pwsh.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true },
  );
  if (result.error || result.status !== 0) {
    fail("failed to seed NSIS sibling registry sentinel before uninstall smoke");
  }
}

function cleanupNsisSiblingRegistrySentinel() {
  const registryKey = "Registry::HKEY_CURRENT_USER\\Software\\ImgConvert contributors\\ImgConvert";
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `if (Test-Path -LiteralPath '${registryKey}') {`,
    `  Remove-ItemProperty -LiteralPath '${registryKey}' -Name 'ImgConvertSmokeSentinel' -ErrorAction SilentlyContinue`,
    `  $k = Get-Item -LiteralPath '${registryKey}'`,
    "  if ($k.ValueCount -eq 0 -and $k.SubKeyCount -eq 0) {",
    `    Remove-Item -LiteralPath '${registryKey}' -ErrorAction SilentlyContinue`,
    "  }",
    "}",
  ].join("\n");
  spawnSync("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
}

async function waitForNsisClearedInstallLocation() {
  const script = buildNsisRegistryCleanupCheckScript();
  const timeoutMs = 10_000;
  const deadline = Date.now() + timeoutMs;
  let lastState = "<none>";
  try {
    while (Date.now() < deadline) {
      const result = spawnSync(
        "pwsh.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { cwd: repoRoot, encoding: "utf8", windowsHide: true },
      );
      if (!result.error && result.status === 0) {
        lastState = String(result.stdout ?? "").trim();
        if (lastState === "CLEAN_AND_PRESERVED") {
          console.log(
            "verified NSIS uninstall cleared HKCU default install location while preserving sibling registry values (/ifempty).",
          );
          return;
        }
        if (lastState === "MISSING_KEY" || lastState.startsWith("MISSING_SENTINEL:")) {
          fail(
            `NSIS uninstall unexpectedly deleted sibling registry values instead of using /ifempty (${lastState})`,
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    fail(
      `NSIS uninstall did not clear HKCU\\Software\\ImgConvert contributors\\ImgConvert default install location (last state: ${lastState})`,
    );
  } finally {
    cleanupNsisSiblingRegistrySentinel();
  }
}

function normalizeWindowsPath(value) {
  return path.win32
    .normalize(String(value))
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

function expectedWindowsArchitecture() {
  const configured = String(process.env.WINDOWS_STORE_PROCESSOR_ARCHITECTURE ?? "")
    .trim()
    .toLowerCase();
  if (configured) {
    if (["x64", "arm64"].includes(configured)) {
      return configured;
    }
    fail(`unsupported WINDOWS_STORE_PROCESSOR_ARCHITECTURE: ${configured}`);
  }
  if (process.arch === "arm64") return "arm64";
  if (process.arch === "x64") return "x64";
  fail(`unsupported Windows Node architecture: ${process.arch}`);
}

function findUninstaller(root) {
  return collectFiles(root).find((file) => path.basename(file).toLowerCase().includes("uninstall"));
}

function standardInstallRoots() {
  return [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "ImgConvert"),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "ImgConvert"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "ImgConvert"),
  ].filter(Boolean);
}

function collectWindowsArtifacts(profile, bundles) {
  const expectedExtensions = {
    msi: ".msi",
    nsis: ".exe",
  };
  const bundleRoot = path.join(cargoTargetRoot(), profile, "bundle");
  const artifacts = [];
  for (const bundle of bundles) {
    const bundleDir = path.join(bundleRoot, bundle);
    artifacts.push(
      ...collectFiles(bundleDir).filter((file) =>
        file.toLowerCase().endsWith(expectedExtensions[bundle]),
      ),
    );
  }
  return artifacts.sort();
}

function collectFiles(dir) {
  try {
    const files = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...collectFiles(entryPath));
      } else if (entry.isFile()) {
        files.push(entryPath);
      }
    }
    return files;
  } catch {
    return [];
  }
}

function parseBundles(value) {
  return value
    .split(",")
    .map((bundle) => bundle.trim().toLowerCase())
    .filter(Boolean);
}

function run(command, args, label, options = {}) {
  console.log(`\n> ${label}`);
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: "inherit",
    windowsVerbatimArguments: options.windowsVerbatimArguments === true,
  });
  if (result.error) {
    if (options.allowFailure) {
      console.warn(`${label} failed to start: ${result.error.message}`);
      return;
    }
    fail(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (options.msiLogPath && existsSync(options.msiLogPath)) {
      const summary = summarizeMsiFailureLog(decodeMsiLogBuffer(readFileSync(options.msiLogPath)));
      if (summary) {
        console.error(summary);
      }
    }
    if (options.allowFailure) {
      console.warn(`${label} failed with exit code ${result.status ?? 1}`);
      return;
    }
    fail(`${label} failed with exit code ${result.status ?? 1}`);
  }
}

function requiredTmpRoot() {
  if (!tmpRoot) {
    fail("temporary install smoke directory was not initialized");
  }
  return tmpRoot;
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function printHelp() {
  console.log(`Usage: node scripts/smoke-windows-installers.mjs [options]

Options:
  --profile=<profile>         release or debug, defaults to release.
  --bundles=<list>            Comma-separated bundles, defaults to msi,nsis.
  --upgrade-from-msi=<path>   Install baseline MSI (e.g. v0.3.1), upgrade in place, verify single ARP entry, .pre-gpui backup, and downgrade block.
  --allow-non-windows         Allow non-Windows artifact preflight.
  --keep-installed            Leave installed packages and temp directory in place.
`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
