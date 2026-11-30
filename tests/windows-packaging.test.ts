// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error -- Production Windows packaging helpers are plain ESM.
const toolsModule = await import("../scripts/windows-packaging-tools.mjs");
const {
  CARGO_PACKAGER_VERSION,
  WINDOWS_IDENTIFIER,
  WINDOWS_MSI_ALLUSERS,
  WINDOWS_MSI_LANGUAGES,
  WINDOWS_MSI_UPGRADE_CODE,
  WINDOWS_NSIS_LANGUAGES,
  WINDOWS_NSIS_TOOLSET,
  WINDOWS_PRODUCT_NAME,
  WINDOWS_PUBLISHER,
  WINDOWS_WIX_TOOLSET,
  WINDOWS_WIX_VERSION,
  buildCargoPackagerConfig,
  deterministicGuidV5,
  renderNativeWixTemplate,
  semverToMsiProductVersion,
  windowsArchDescriptor,
  windowsBundleArtifactNames,
} = toolsModule;

// @ts-expect-error -- Production MSI property validator is plain ESM.
const msiPropsModule = await import("../scripts/check-windows-msi-properties.mjs");
const { inferMsiExpectationsFromFilename, validateMsiInspectionRecord } = msiPropsModule;

// @ts-expect-error -- Production installer smoke validator is plain ESM.
const installerSmokeModule = await import("../scripts/smoke-windows-installers.mjs");
const { verifySettingsPathsSmokeReport } = installerSmokeModule;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Windows GPUI direct packaging (MSI + NSIS) contract", () => {
  it("pins cargo-packager, WiX 3.14.1, and NSIS 3.09 SHA-256 toolset digests", () => {
    expect(CARGO_PACKAGER_VERSION).toBe("0.11.8");
    expect(WINDOWS_WIX_VERSION).toBe("3.14.1");
    expect(WINDOWS_WIX_TOOLSET.url).toContain("wix3141rtm/wix314-binaries.zip");
    expect(WINDOWS_WIX_TOOLSET.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(WINDOWS_NSIS_TOOLSET.nsis.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(WINDOWS_NSIS_TOOLSET.applicationIdPlugin.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("maps SemVer release versions to valid numeric MSI ProductVersions", () => {
    expect(semverToMsiProductVersion("0.3.1")).toBe("0.3.1.0");
    expect(semverToMsiProductVersion("0.4.0-alpha.1")).toBe("0.4.0.1");
    expect(semverToMsiProductVersion("0.4.0-beta.2")).toBe("0.4.0.1002");
    expect(semverToMsiProductVersion("0.4.0-rc.3+build.9")).toBe("0.4.0.2003");
    expect(semverToMsiProductVersion("0.4.0")).toBe("0.4.0.0");
    expect(() => semverToMsiProductVersion("256.0.0")).toThrow(/bounds exceeded/);
    expect(() => semverToMsiProductVersion("0.4.0-preview.1")).toThrow(/unsupported SemVer/);
  });

  it("locks v0.3.1 UpgradeCode, perMachine ALLUSERS, AllowDowngrades=no, ARM64, and zero WebView2 in main.wxs", () => {
    const mainWxs = readFileSync("packaging/windows/main.wxs", "utf8");
    expect(mainWxs).toContain(`UpgradeCode="${WINDOWS_MSI_UPGRADE_CODE}"`);
    expect(mainWxs).toContain('InstallScope="perMachine"');
    expect(mainWxs).toContain('InstallerVersion="500"');
    expect(mainWxs).toContain('AllowDowngrades="no"');
    expect(mainWxs).toContain('DowngradeErrorMessage="!(loc.DowngradeErrorMessage)"');
    expect(mainWxs).toContain('<?elseif $(sys.BUILDARCH)="arm64"?>');
    expect(mainWxs).toContain("PrevInstallDirNoName");
    expect(mainWxs).toContain("PrevInstallDirWithName");
    expect(mainWxs).not.toContain("WVRTINSTALLED");
    expect(mainWxs).not.toContain("MicrosoftEdgeWebview2");
    expect(mainWxs).not.toContain("EdgeUpdate");

    const rendered = renderNativeWixTemplate(mainWxs, {
      product_name: WINDOWS_PRODUCT_NAME,
      manufacturer: WINDOWS_PUBLISHER,
      version: "0.4.0.1",
      identifier: WINDOWS_IDENTIFIER,
      path_component_guid: deterministicGuidV5("test"),
      app_exe_source: "C:\\stage\\ImgConvert.exe",
      icon_path: "C:\\stage\\icon.ico",
      license: "C:\\stage\\LICENSE.rtf",
      resources: "",
      resource_file_ids: [],
    });
    expect(rendered).not.toMatch(/\{\{[^}]+\}\}/u);
    expect(rendered).toContain('Version="0.4.0.1"');
    expect(rendered).toContain('UpgradeCode="ba075ad0-d952-596d-89cd-74db50d2c403"');

    const enWxl = readFileSync("packaging/windows/wix/en-US.wxl", "utf8");
    const zhWxl = readFileSync("packaging/windows/wix/zh-CN.wxl", "utf8");
    expect(enWxl).toContain('<String Id="CargoPackagerLanguage">1033</String>');
    expect(zhWxl).toContain('<String Id="CargoPackagerLanguage">2052</String>');
    expect(zhWxl).toContain("无法降级安装");
  });

  it("generates schema-valid cargo-packager 0.11.8 configs for x64 and arm64 WiX + NSIS", () => {
    for (const arch of ["x64", "arm64"]) {
      const desc = windowsArchDescriptor(arch);
      expect(windowsBundleArtifactNames("0.4.0-alpha.1", arch)).toEqual({
        msi: [
          `ImgConvert_0.4.0-alpha.1_${arch}_en-US.msi`,
          `ImgConvert_0.4.0-alpha.1_${arch}_zh-CN.msi`,
        ],
        nsis: `ImgConvert_0.4.0-alpha.1_${arch}-setup.exe`,
      });

      const wixCfg = buildCargoPackagerConfig({
        format: "wix",
        version: "0.4.0-alpha.1",
        archOrTarget: arch,
        binariesDir: "/tmp/bin",
        outDir: "/tmp/out",
        repoRoot: process.cwd(),
      });
      expect(wixCfg.version).toBe("0.4.0.1");
      expect(wixCfg.targetTriple).toBe(desc.rustTarget);
      expect(wixCfg.windows.allowDowngrades).toBe(false);
      expect(wixCfg.wix.template).toMatch(/packaging[\\/]windows[\\/]main\.wxs$/u);
      expect(wixCfg.wix.languages.map((item: { identifier: string }) => item.identifier)).toEqual(
        WINDOWS_MSI_LANGUAGES,
      );
      expect("upgradeCode" in wixCfg.wix).toBe(false);

      const nsisCfg = buildCargoPackagerConfig({
        format: "nsis",
        version: "0.4.0-alpha.1",
        archOrTarget: arch,
        binariesDir: "/tmp/bin",
        outDir: "/tmp/out",
        repoRoot: process.cwd(),
      });
      expect(nsisCfg.version).toBe("0.4.0-alpha.1");
      expect(nsisCfg.windows.allowDowngrades).toBe(false);
      expect(nsisCfg.nsis.installMode).toBe("currentUser");
      expect(nsisCfg.nsis.languages).toEqual(WINDOWS_NSIS_LANGUAGES);
      expect(nsisCfg.nsis.displayLanguageSelector).toBe(false);
      expect(nsisCfg.nsis.compression).toBe("lzma");
    }
  });

  it("validates MSI Property, Upgrade, SummaryInformation, and unsigned Authenticode records fail-closed", () => {
    const expectedX64 = inferMsiExpectationsFromFilename(
      "ImgConvert_0.4.0-alpha.1_x64_en-US.msi",
      "0.4.0-alpha.1",
    );
    const validRecord = {
      properties: {
        UpgradeCode: `{${WINDOWS_MSI_UPGRADE_CODE.toUpperCase()}}`,
        ALLUSERS: WINDOWS_MSI_ALLUSERS,
        ProductVersion: "0.4.0.1",
        ProductName: WINDOWS_PRODUCT_NAME,
        Manufacturer: WINDOWS_PUBLISHER,
        ProductLanguage: "1033",
      },
      upgradeRows: [
        {
          upgradeCode: `{${WINDOWS_MSI_UPGRADE_CODE.toUpperCase()}}`,
          versionMin: "0.4.0.1",
          versionMax: "",
          attributes: 2,
          actionProperty: "WIX_DOWNGRADE_DETECTED",
        },
        {
          upgradeCode: `{${WINDOWS_MSI_UPGRADE_CODE.toUpperCase()}}`,
          versionMin: "",
          versionMax: "0.4.0.1",
          attributes: 769,
          actionProperty: "WIX_UPGRADE_DETECTED",
        },
      ],
      summaryTemplate: "x64;1033",
      authenticodeStatus: "NotSigned",
    };
    expect(validateMsiInspectionRecord(validRecord, expectedX64)).toEqual([]);

    const expectedArm64Zh = inferMsiExpectationsFromFilename(
      "ImgConvert_0.4.0-alpha.1_arm64_zh-CN.msi",
      "0.4.0-alpha.1",
    );
    expect(
      validateMsiInspectionRecord(
        {
          ...validRecord,
          properties: { ...validRecord.properties, ProductLanguage: "2052" },
          summaryTemplate: "Arm64;2052",
        },
        expectedArm64Zh,
      ),
    ).toEqual([]);

    // Drift in UpgradeCode, ALLUSERS, Platform, downgrade guard, WebView2, or signature must fail.
    expect(
      validateMsiInspectionRecord(
        {
          ...validRecord,
          properties: {
            ...validRecord.properties,
            UpgradeCode: "{00000000-0000-0000-0000-000000000000}",
            ALLUSERS: "",
            WVRTINSTALLED: "1",
          },
          upgradeRows: [],
          summaryTemplate: "Intel;1033",
          authenticodeStatus: "Valid",
        },
        expectedX64,
      ).length,
    ).toBeGreaterThanOrEqual(6);
  });

  it("verifies settings migration smoke reports and rejects missing .pre-gpui or split-brain paths", () => {
    const okReport = {
      event: "settings-paths-smoke",
      appDataDir: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert",
      canonicalAppDataDir: "\\\\?\\C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert",
      settingsFile: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\settings.json",
      canonicalSettingsFile:
        "\\\\?\\C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\settings.json",
      preGpuiBackupFile:
        "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\settings.json.pre-gpui",
      canonicalPreGpuiBackupFile:
        "\\\\?\\C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\settings.json.pre-gpui",
      preGpuiBackupExists: true,
      instanceLockFile: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\instance.lock",
      canonicalInstanceLockFile:
        "\\\\?\\C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\instance.lock",
      instanceLockAcquired: true,
      writeJournalDir: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\pending-writes",
      canonicalWriteJournalDir:
        "\\\\?\\C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\pending-writes",
      writeJournalWritable: true,
      settingsFormat: "webp",
      settingsQuality: 77,
      legacySmokeMarker: "v0.3.1-upgrade-smoke",
    };

    expect(
      verifySettingsPathsSmokeReport(okReport, {
        requirePreGpuiBackup: true,
        expectedLegacyMarker: "v0.3.1-upgrade-smoke",
        expectedFormat: "webp",
        expectedQuality: 77,
      }),
    ).toEqual([]);

    expect(
      verifySettingsPathsSmokeReport(
        { ...okReport, preGpuiBackupExists: false, legacySmokeMarker: null },
        { requirePreGpuiBackup: true, expectedLegacyMarker: "v0.3.1-upgrade-smoke" },
      ),
    ).toHaveLength(2);
  });

  it("passes non-Windows preflight for both x64 and arm64 packager & MSI property CLI scripts", () => {
    for (const arch of ["x64", "arm64"]) {
      const pack = spawnSync(
        process.execPath,
        ["scripts/package-windows-gpui.mjs", "--allow-non-windows", `--arch=${arch}`],
        { encoding: "utf8" },
      );
      expect(pack.status, pack.stderr).toBe(0);
      expect(pack.stdout).toContain(`arch=${arch}`);
    }

    const dir = mkdtempSync(path.join(tmpdir(), "imgconvert-msi-cli-"));
    tempDirs.push(dir);
    const stub = path.join(dir, "ImgConvert_0.4.0-alpha.1_arm64_zh-CN.msi");
    writeFileSync(stub, "stub-msi");
    const propCheck = spawnSync(
      process.execPath,
      ["scripts/check-windows-msi-properties.mjs", "--allow-non-windows", stub],
      { encoding: "utf8" },
    );
    expect(propCheck.status, propCheck.stderr).toBe(0);
    expect(propCheck.stdout).toContain("Platform=Arm64, LCID=2052");
  });
});
