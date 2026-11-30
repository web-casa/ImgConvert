// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  WINDOWS_MSI_ALLUSERS,
  WINDOWS_MSI_UPGRADE_CODE,
  WINDOWS_PRODUCT_NAME,
  WINDOWS_PUBLISHER,
  WINDOWS_WIX_LOCALE_META,
  normalizeGuid,
  semverToMsiProductVersion,
  semverToMsiVersionRank,
  windowsArchDescriptor,
  windowsPowerShellEnv,
} from "./windows-packaging-tools.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");

export function inferMsiExpectationsFromFilename(filePath, semverVersion) {
  const base = path.basename(filePath);
  const match = /^ImgConvert_(.+)_(x64|arm64)_(en-US|zh-CN)\.msi$/u.exec(base);
  if (!match) {
    throw new Error(`unexpected Windows MSI filename format: ${base}`);
  }
  const [, fileVersion, archName, language] = match;
  if (semverVersion && fileVersion !== semverVersion) {
    throw new Error(`MSI filename version ${fileVersion} does not match expected ${semverVersion}`);
  }
  const arch = windowsArchDescriptor(archName);
  const locale = WINDOWS_WIX_LOCALE_META[language];
  return {
    fileName: base,
    version: fileVersion,
    expectedProductVersion: semverToMsiProductVersion(fileVersion),
    expectedVersionRank: semverToMsiVersionRank(fileVersion),
    arch: arch.arch,
    expectedPlatform: arch.msiPlatform,
    language,
    expectedLcid: locale.lcid,
  };
}

/**
 * Validates a parsed MSI inspection record against all v0.3.1 upgrade-in-place
 * and direct-channel guardrails (UpgradeCode, ALLUSERS=1, ProductVersion,
 * SummaryInformation platform/LCID, downgrade-blocking Upgrade row, zero
 * WebView2 properties, and unsigned Authenticode status).
 */
export function validateMsiInspectionRecord(record, expected) {
  const failures = [];
  const props = record?.properties ?? {};
  const upgradeRows = Array.isArray(record?.upgradeRows) ? record.upgradeRows : [];

  if (normalizeGuid(props.UpgradeCode) !== normalizeGuid(WINDOWS_MSI_UPGRADE_CODE)) {
    failures.push(
      `MSI UpgradeCode mismatch: expected {${WINDOWS_MSI_UPGRADE_CODE}}, got ${props.UpgradeCode ?? "<missing>"}`,
    );
  }
  if (String(props.ALLUSERS ?? "").trim() !== WINDOWS_MSI_ALLUSERS) {
    failures.push(
      `MSI ALLUSERS scope mismatch: expected ${WINDOWS_MSI_ALLUSERS} (perMachine, matching v0.3.1), got ${props.ALLUSERS ?? "<missing>"}`,
    );
  }
  if (String(props.ProductVersion ?? "").trim() !== expected.expectedProductVersion) {
    failures.push(
      `MSI ProductVersion mismatch: expected ${expected.expectedProductVersion}, got ${props.ProductVersion ?? "<missing>"}`,
    );
  }
  if (
    expected.expectedVersionRank &&
    String(props.CURRENT_VERSION_RANK ?? "").trim() !== expected.expectedVersionRank
  ) {
    failures.push(
      `MSI CURRENT_VERSION_RANK mismatch: expected ${expected.expectedVersionRank}, got ${props.CURRENT_VERSION_RANK ?? "<missing>"}`,
    );
  }
  if (String(props.ProductName ?? "").trim() !== WINDOWS_PRODUCT_NAME) {
    failures.push(
      `MSI ProductName mismatch: expected ${WINDOWS_PRODUCT_NAME}, got ${props.ProductName ?? "<missing>"}`,
    );
  }
  if (String(props.Manufacturer ?? "").trim() !== WINDOWS_PUBLISHER) {
    failures.push(
      `MSI Manufacturer mismatch: expected ${WINDOWS_PUBLISHER}, got ${props.Manufacturer ?? "<missing>"}`,
    );
  }
  if (
    expected.expectedLcid &&
    String(props.ProductLanguage ?? "").trim() !== expected.expectedLcid
  ) {
    failures.push(
      `MSI ProductLanguage LCID mismatch: expected ${expected.expectedLcid} (${expected.language}), got ${props.ProductLanguage ?? "<missing>"}`,
    );
  }

  for (const forbiddenProp of [
    "WVRTINSTALLED",
    "INSTALLED_WEBVIEW2_VERSION",
    "MINIMUM_WEBVIEW2_VERSION",
  ]) {
    if (Object.hasOwn(props, forbiddenProp)) {
      failures.push(`pure GPUI MSI must not define legacy WebView2 property ${forbiddenProp}`);
    }
  }

  const template = String(record?.summaryTemplate ?? "").trim();
  const platformToken = template.split(";", 1)[0]?.trim() ?? "";
  if (platformToken.toLowerCase() !== expected.expectedPlatform.toLowerCase()) {
    failures.push(
      `MSI SummaryInformation Template platform mismatch: expected ${expected.expectedPlatform}, got ${template || "<missing>"}`,
    );
  }

  const downgradeBlockRow = upgradeRows.find(
    (row) =>
      normalizeGuid(row.upgradeCode) === normalizeGuid(WINDOWS_MSI_UPGRADE_CODE) &&
      String(row.actionProperty ?? "").trim() === "WIX_DOWNGRADE_DETECTED" &&
      (Number(row.attributes) & 2) === 2,
  );
  if (!downgradeBlockRow) {
    failures.push(
      "MSI Upgrade table is missing a MajorUpgrade downgrade-blocking WIX_DOWNGRADE_DETECTED entry",
    );
  }

  const upgradePreviousRow = upgradeRows.find(
    (row) =>
      normalizeGuid(row.upgradeCode) === normalizeGuid(WINDOWS_MSI_UPGRADE_CODE) &&
      String(row.actionProperty ?? "").trim() === "WIX_UPGRADE_DETECTED",
  );
  if (!upgradePreviousRow) {
    failures.push(
      "MSI Upgrade table is missing a MajorUpgrade WIX_UPGRADE_DETECTED entry for v0.3.1 in-place upgrades",
    );
  }

  if (expected.requireUnsigned !== false) {
    const signatureStatus = String(record?.authenticodeStatus ?? "").trim();
    if (signatureStatus !== "NotSigned") {
      failures.push(
        `GitHub direct Windows MSI must remain intentionally unsigned (NotSigned), got ${signatureStatus || "<missing>"}`,
      );
    }
  }

  const expectedRegKey = `Software\\${WINDOWS_PUBLISHER}\\${WINDOWS_PRODUCT_NAME}`;
  for (const [tableName, rawKeys] of [
    ["Registry", record?.registryKeys],
    ["RegLocator", record?.regLocatorKeys],
  ]) {
    if (rawKeys === undefined) continue;
    const keys = Array.isArray(rawKeys) ? rawKeys.map(String) : [String(rawKeys)];
    for (const key of keys) {
      if (key.includes("{{") || key.includes("}}")) {
        failures.push(
          `MSI ${tableName} table contains unrendered Handlebars token in registry key: ${key}`,
        );
      }
      if (/^software[^\\]/iu.test(key)) {
        failures.push(
          `MSI ${tableName} table contains malformed root registry key without Software\\ separator: ${key}`,
        );
      }
    }
    if (!keys.some((key) => key.toLowerCase() === expectedRegKey.toLowerCase())) {
      failures.push(`MSI ${tableName} table is missing expected registry key ${expectedRegKey}`);
    }
  }

  return failures;
}

export function inspectMsiOnWindows(msiPath) {
  if (os.platform() !== "win32") {
    throw new Error("inspectMsiOnWindows requires Windows");
  }
  const script = `
$ErrorActionPreference = 'Stop'
$msiPath = [System.IO.Path]::GetFullPath($env:IMGCONVERT_MSI_PATH)
$installer = New-Object -ComObject WindowsInstaller.Installer
$db = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($msiPath, 0))

$properties = @{}
$propView = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @('SELECT Property, Value FROM Property'))
$propView.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $propView, $null) | Out-Null
while ($true) {
  $rec = $propView.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $propView, $null)
  if ($null -eq $rec) { break }
  $k = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(1))
  $v = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(2))
  $properties[$k] = $v
}

$upgradeRows = @()
$upgView = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @('SELECT UpgradeCode, VersionMin, VersionMax, Attributes, ActionProperty FROM Upgrade'))
$upgView.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $upgView, $null) | Out-Null
while ($true) {
  $rec = $upgView.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $upgView, $null)
  if ($null -eq $rec) { break }
  $upgradeRows += [ordered]@{
    upgradeCode = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(1))
    versionMin = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(2))
    versionMax = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(3))
    attributes = [int]$rec.GetType().InvokeMember('IntegerData', 'GetProperty', $null, $rec, @(4))
    actionProperty = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(5))
  }
}

$registryKeys = @()
try {
  $regView = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @('SELECT \`Key\` FROM \`Registry\`'))
  $regView.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $regView, $null) | Out-Null
  while ($true) {
    $rec = $regView.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $regView, $null)
    if ($null -eq $rec) { break }
    $registryKeys += [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(1))
  }
} catch {}

$regLocatorKeys = @()
try {
  $locView = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @('SELECT \`Key\` FROM \`RegLocator\`'))
  $locView.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $locView, $null) | Out-Null
  while ($true) {
    $rec = $locView.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $locView, $null)
    if ($null -eq $rec) { break }
    $regLocatorKeys += [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(1))
  }
} catch {}

$summary = $db.GetType().InvokeMember('SummaryInformation', 'GetProperty', $null, $db, @(0))
$summaryTemplate = $summary.GetType().InvokeMember('Property', 'GetProperty', $null, $summary, @(7))
$sig = Get-AuthenticodeSignature -FilePath $msiPath

$result = [ordered]@{
  path = $msiPath
  properties = $properties
  upgradeRows = $upgradeRows
  registryKeys = $registryKeys
  regLocatorKeys = $regLocatorKeys
  summaryTemplate = [string]$summaryTemplate
  authenticodeStatus = [string]$sig.Status
}
$result | ConvertTo-Json -Depth 6 -Compress
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const run = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      cwd: repoRoot,
      env: windowsPowerShellEnv({ IMGCONVERT_MSI_PATH: msiPath }),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (run.error || run.status !== 0) {
    throw new Error(
      `MSI COM inspection failed for ${msiPath}: ${(run.stderr || run.stdout || run.error?.message || "").trim()}`,
    );
  }
  const lines = run.stdout.trim().split(/\r?\n/u).filter(Boolean);
  return JSON.parse(lines.at(-1));
}

function main() {
  const msiFiles = [];
  let expectedVersion = JSON.parse(
    readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  ).version;
  let allowNonWindows = false;

  for (const arg of process.argv.slice(2)) {
    if (arg === "--") continue;
    if (arg.startsWith("--version=")) {
      expectedVersion = arg.slice("--version=".length).trim();
    } else if (arg === "--allow-non-windows") {
      allowNonWindows = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown argument: ${arg}`);
    } else {
      msiFiles.push(path.resolve(repoRoot, arg));
    }
  }
  if (msiFiles.length === 0) {
    throw new Error(
      "Usage: node scripts/check-windows-msi-properties.mjs [--version=<semver>] <file.msi>...",
    );
  }
  for (const msiFile of msiFiles) {
    if (!existsSync(msiFile) || statSync(msiFile).size <= 0) {
      throw new Error(`MSI file is missing or empty: ${msiFile}`);
    }
    const expected = inferMsiExpectationsFromFilename(msiFile, expectedVersion);
    if (os.platform() !== "win32") {
      if (!allowNonWindows) {
        throw new Error(
          "MSI Property table inspection requires Windows (pass --allow-non-windows for filename preflight).",
        );
      }
      console.log(
        `preflight ok ${expected.fileName} (expected ProductVersion=${expected.expectedProductVersion}, Platform=${expected.expectedPlatform}, LCID=${expected.expectedLcid})`,
      );
      continue;
    }
    const record = inspectMsiOnWindows(msiFile);
    const failures = validateMsiInspectionRecord(record, expected);
    if (failures.length > 0) {
      throw new Error(`${expected.fileName} failed MSI property gate:\n- ${failures.join("\n- ")}`);
    }
    console.log(
      `ok ${expected.fileName} (UpgradeCode=${record.properties.UpgradeCode}, ALLUSERS=${record.properties.ALLUSERS}, ProductVersion=${record.properties.ProductVersion}, Template=${record.summaryTemplate}, Signature=${record.authenticodeStatus})`,
    );
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(scriptPath);
  } catch {
    return path.resolve(process.argv[1]) === scriptPath;
  }
}

if (isDirectExecution()) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
