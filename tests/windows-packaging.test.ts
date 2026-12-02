// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
  cargoPackagerCacheDir,
  cargoPackagerToolsDir,
  deterministicGuidV5,
  fetchBufferWithRetry,
  findForbiddenWindowsRuntimeDlls,
  inspectPeBinary,
  renderNativeWixTemplate,
  semverToCargoPackagerWixVersion,
  semverToMsiProductVersion,
  semverToMsiVersionRank,
  stageWixTemplateWithVersionRank,
  windowsArchDescriptor,
  windowsPowerShellEnv,
  windowsBundleArtifactNames,
} = toolsModule;

// @ts-expect-error -- Production MSI property validator is plain ESM.
const msiPropsModule = await import("../scripts/check-windows-msi-properties.mjs");
const { inferMsiExpectationsFromFilename, validateMsiInspectionRecord } = msiPropsModule;

// @ts-expect-error -- Production installer smoke validator is plain ESM.
const installerSmokeModule = await import("../scripts/smoke-windows-installers.mjs");
const {
  buildAddRemoveEntryCountScript,
  buildNsisRegistryCleanupCheckScript,
  decodeMsiLogBuffer,
  summarizeMsiFailureLog,
  verifyMsiDowngradeBlocked,
  verifySettingsPathsSmokeReport,
} = installerSmokeModule;

// @ts-expect-error -- Production runtime smoke launcher helper is plain ESM.
const runtimeSmokeModule = await import("../scripts/smoke-windows-runtime.mjs");
const { resolveCommand: resolveWindowsSmokeCommand } = runtimeSmokeModule;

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

  it("maps SemVer release versions to valid numeric MSI ProductVersions, cargo-packager SemVer, and monotonic VersionRank", () => {
    expect(semverToMsiProductVersion("0.3.1")).toBe("0.3.1.0");
    expect(semverToMsiProductVersion("0.4.0-alpha.1")).toBe("0.4.0.1");
    expect(semverToMsiProductVersion("0.4.0-beta.2")).toBe("0.4.0.1002");
    expect(semverToMsiProductVersion("0.4.0-rc.3+build.9")).toBe("0.4.0.2003");
    expect(semverToMsiProductVersion("0.4.0")).toBe("0.4.0.0");

    // cargo-packager 0.11.8 requires valid SemVer with numeric build metadata (`major.minor.patch+build`).
    expect(semverToCargoPackagerWixVersion("0.4.0-alpha.1")).toBe("0.4.0+1");
    expect(semverToCargoPackagerWixVersion("0.4.0-beta.2")).toBe("0.4.0+1002");
    expect(semverToCargoPackagerWixVersion("0.4.0")).toBe("0.4.0+0");

    // VersionRank must strictly order prereleases < stable within the same major.minor.patch.
    const ordered = [
      "0.3.1",
      "0.4.0-alpha.1",
      "0.4.0-alpha.2",
      "0.4.0-beta.1",
      "0.4.0-rc.1",
      "0.4.0",
      "0.4.1-alpha.1",
      "0.4.1",
    ].map((version) => semverToMsiVersionRank(version));
    for (let i = 1; i < ordered.length; i += 1) {
      expect(ordered[i - 1] < ordered[i]).toBe(true);
    }

    expect(() => semverToMsiProductVersion("256.0.0")).toThrow(/bounds exceeded/);
    expect(() => semverToMsiProductVersion("0.4.0-preview.1")).toThrow(/unsupported SemVer/);
  });

  it("enforces cargo-packager cache path vs custom IMGCONVERT_WINDOWS_TOOLS_DIR override", () => {
    const fakeLocalAppData = "/tmp/fake-localappdata";
    const defaultCache = cargoPackagerCacheDir({ LOCALAPPDATA: fakeLocalAppData });
    expect(defaultCache).toBe(path.resolve(fakeLocalAppData, ".cargo-packager"));
    expect(
      cargoPackagerToolsDir({
        forCargoPackager: true,
        env: { LOCALAPPDATA: fakeLocalAppData },
      }),
    ).toBe(defaultCache);
    expect(() =>
      cargoPackagerToolsDir({
        forCargoPackager: true,
        env: {
          LOCALAPPDATA: fakeLocalAppData,
          IMGCONVERT_WINDOWS_TOOLS_DIR: "/tmp/custom-tools",
        },
      }),
    ).toThrow(/cannot be honored by cargo-packager/);
    expect(
      cargoPackagerToolsDir({
        forCargoPackager: false,
        env: {
          LOCALAPPDATA: fakeLocalAppData,
          IMGCONVERT_WINDOWS_TOOLS_DIR: "/tmp/custom-tools",
        },
      }),
    ).toBe(path.resolve("/tmp/custom-tools"));
  });

  it("locks v0.3.1 UpgradeCode, perMachine ALLUSERS, AllowDowngrades=no, same-triple VersionRank guard, ARM64, and zero WebView2 in main.wxs", () => {
    const mainWxs = readFileSync("packaging/windows/main.wxs", "utf8");
    expect(mainWxs).toContain(`UpgradeCode="${WINDOWS_MSI_UPGRADE_CODE}"`);
    expect(mainWxs).toContain('InstallScope="perMachine"');
    expect(mainWxs).toContain('InstallerVersion="500"');
    expect(mainWxs).toContain('AllowDowngrades="no"');
    expect(mainWxs).toContain('DowngradeErrorMessage="!(loc.DowngradeErrorMessage)"');
    expect(mainWxs).toContain("INSTALLED_VERSION_RANK");
    expect(mainWxs).toContain("CURRENT_VERSION_RANK");
    expect(mainWxs).toContain("VersionRankRegistry");
    expect(mainWxs).toContain('<?elseif $(sys.BUILDARCH)="arm64"?>');
    expect(mainWxs).toContain("PrevInstallDirNoName");
    expect(mainWxs).toContain("PrevInstallDirWithName");
    expect(mainWxs).not.toContain("WVRTINSTALLED");
    expect(mainWxs).not.toContain("MicrosoftEdgeWebview2");
    expect(mainWxs).not.toContain("EdgeUpdate");
    // In cargo-packager's Handlebars engine, single `\{{var}}` escapes the mustache
    // without emitting a backslash, corrupting HKLM/HKCU registry paths. Every
    // backslash before `{{` must be doubled (`\\{{`).
    expect(mainWxs).not.toMatch(/(?<!\\)\\\{\{/u);

    const staged = stageWixTemplateWithVersionRank(mainWxs, "0.4.0-alpha.1");
    expect(staged).not.toContain("@@IMGCONVERT_VERSION_RANK@@");
    expect(staged).toContain(`Value="${semverToMsiVersionRank("0.4.0-alpha.1")}"`);

    const rendered = renderNativeWixTemplate(staged, {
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
    expect(rendered).toContain('Key="Software\\ImgConvert contributors\\ImgConvert"');
    expect(rendered).not.toContain('Key="Software\\\\');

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
      expect(wixCfg.version).toBe("0.4.0+1");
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
      expect(nsisCfg.nsis.template).toMatch(/packaging[\\/]windows[\\/]nsis[\\/]installer\.nsi$/u);
      expect(nsisCfg.nsis.installMode).toBe("currentUser");
      expect(nsisCfg.nsis.languages).toEqual(WINDOWS_NSIS_LANGUAGES);
      expect(nsisCfg.nsis.displayLanguageSelector).toBe(false);
      expect(nsisCfg.nsis.compression).toBe("lzma");
    }

    const nsisTemplate = readFileSync("packaging/windows/nsis/installer.nsi", "utf8");
    expect(nsisTemplate).toContain("cargo-packager@cargo-packager-v0.11.8");
    expect(nsisTemplate).toContain('DeleteRegValue SHCTX "${MANUPRODUCTKEY}" ""');
    expect(nsisTemplate).toContain('DeleteRegKey /ifempty SHCTX "${MANUPRODUCTKEY}"');
    const cleanupScript = buildNsisRegistryCleanupCheckScript();
    expect(cleanupScript).toContain("CLEAN_AND_PRESERVED");
    expect(cleanupScript).toContain("ImgConvertSmokeSentinel");
  });

  it("validates MSI Property, Upgrade, SummaryInformation, VersionRank, and unsigned Authenticode records fail-closed", () => {
    const expectedX64 = inferMsiExpectationsFromFilename(
      "ImgConvert_0.4.0-alpha.1_x64_en-US.msi",
      "0.4.0-alpha.1",
    );
    const validRecord = {
      properties: {
        UpgradeCode: `{${WINDOWS_MSI_UPGRADE_CODE.toUpperCase()}}`,
        ALLUSERS: WINDOWS_MSI_ALLUSERS,
        ProductVersion: "0.4.0.1",
        CURRENT_VERSION_RANK: semverToMsiVersionRank("0.4.0-alpha.1"),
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
      registryKeys: [`Software\\${WINDOWS_PUBLISHER}\\${WINDOWS_PRODUCT_NAME}`],
      regLocatorKeys: [`Software\\${WINDOWS_PUBLISHER}\\${WINDOWS_PRODUCT_NAME}`],
    };
    expect(validateMsiInspectionRecord(validRecord, expectedX64)).toEqual([]);

    // Unrendered Handlebars registry keys (e.g. from single-backslash `\{{`) must fail immediately.
    const brokenRegistryFailures = validateMsiInspectionRecord(
      {
        ...validRecord,
        registryKeys: ["Software{{manufacturer}}{{product_name}}"],
        regLocatorKeys: ["Software{{manufacturer}}{{product_name}}"],
      },
      expectedX64,
    );
    expect(brokenRegistryFailures.length).toBeGreaterThanOrEqual(4);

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

    // Drift in UpgradeCode, ALLUSERS, CURRENT_VERSION_RANK, Platform, downgrade guard, WebView2, or signature must fail.
    expect(
      validateMsiInspectionRecord(
        {
          ...validRecord,
          properties: {
            ...validRecord.properties,
            UpgradeCode: "{00000000-0000-0000-0000-000000000000}",
            ALLUSERS: "",
            CURRENT_VERSION_RANK: "@@IMGCONVERT_VERSION_RANK@@",
            WVRTINSTALLED: "1",
          },
          upgradeRows: [],
          summaryTemplate: "Intel;1033",
          authenticodeStatus: "Valid",
        },
        expectedX64,
      ).length,
    ).toBeGreaterThanOrEqual(7);
  });

  it("verifies PowerShell ARP query syntax, MSI downgrade log evidence, and isolated settings smoke reports", () => {
    const psScript = buildAddRemoveEntryCountScript();
    expect(psScript).toContain("\n");
    expect(psScript).not.toContain(",;");
    expect(psScript).not.toContain("(;");

    // UTF-16LE BOM MSI log decoding + explicit downgrade guard evidence checks.
    const utf16Log = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        "Action start: FindRelatedProducts.\r\nPROPERTY CHANGE: Adding WIX_DOWNGRADE_DETECTED property.\r\n",
        "utf16le",
      ),
    ]);
    expect(decodeMsiLogBuffer(utf16Log)).toContain("WIX_DOWNGRADE_DETECTED");
    expect(
      verifyMsiDowngradeBlocked({
        status: 1603,
        error: null,
        logText: decodeMsiLogBuffer(utf16Log),
      }),
    ).toEqual([]);
    expect(
      verifyMsiDowngradeBlocked({
        status: 1603,
        error: null,
        logText: "A newer version of ImgConvert is already installed.",
      }),
    ).toEqual([]);
    expect(
      verifyMsiDowngradeBlocked({
        status: 1603,
        error: null,
        logText: "已安装更新版本的 ImgConvert，无法降级安装。",
      }),
    ).toEqual([]);
    expect(
      summarizeMsiFailureLog(
        [
          "Action start 17:30:36: WriteRegistryValues.",
          "Error 1406. Could not write value VersionRank to key \\Software{{manufacturer}}{{product_name}}.",
          "Action ended 17:30:37: WriteRegistryValues. Return value 3.",
        ].join("\r\n"),
      ),
    ).toContain("Error 1406");
    // Non-zero exit without downgrade evidence or wrong exit code (e.g. 1618 busy) must fail.
    expect(
      verifyMsiDowngradeBlocked({
        status: 1618,
        error: null,
        logText: "Another installation is already in progress.",
      }).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      verifyMsiDowngradeBlocked({
        status: null,
        error: new Error("ENOENT"),
        logText: "",
      }),
    ).toHaveLength(1);

    const okReport = {
      event: "settings-paths-smoke",
      platformAppDataDir: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert",
      isolatedOverride: true,
      appDataDir: "C:\\Temp\\appdata-msi",
      canonicalAppDataDir: "\\\\?\\C:\\Temp\\appdata-msi",
      settingsFile: "C:\\Temp\\appdata-msi\\settings.json",
      canonicalSettingsFile: "\\\\?\\C:\\Temp\\appdata-msi\\settings.json",
      preGpuiBackupFile: "C:\\Temp\\appdata-msi\\settings.json.pre-gpui",
      canonicalPreGpuiBackupFile: "\\\\?\\C:\\Temp\\appdata-msi\\settings.json.pre-gpui",
      preGpuiBackupExists: true,
      instanceLockFile: "C:\\Temp\\appdata-msi\\instance.lock",
      canonicalInstanceLockFile: "\\\\?\\C:\\Temp\\appdata-msi\\instance.lock",
      instanceLockAcquired: true,
      writeJournalDir: "C:\\Temp\\appdata-msi\\pending-writes",
      canonicalWriteJournalDir: "\\\\?\\C:\\Temp\\appdata-msi\\pending-writes",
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
        expectedAppDataDir: "C:\\Temp\\appdata-msi",
        requirePlatformAppDataSuffix: "com.ivmm.imgconvert",
      }),
    ).toEqual([]);

    expect(
      verifySettingsPathsSmokeReport(
        {
          ...okReport,
          appDataDir: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert",
          canonicalAppDataDir: "\\\\?\\C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert",
          preGpuiBackupExists: false,
          legacySmokeMarker: null,
        },
        {
          requirePreGpuiBackup: true,
          expectedLegacyMarker: "v0.3.1-upgrade-smoke",
          expectedAppDataDir: "C:\\Temp\\appdata-msi",
        },
      ).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it.skipIf(process.platform === "win32")(
    "passes non-Windows preflight for both x64 and arm64 packager & MSI property CLI scripts",
    () => {
      for (const arch of ["x64", "arm64"]) {
        const pack = spawnSync(
          process.execPath,
          ["scripts/package-windows-gpui.mjs", "--allow-non-windows", `--arch=${arch}`],
          { cwd: repoRoot, encoding: "utf8" },
        );
        expect(pack.status, pack.stderr).toBe(0);
        expect(pack.stdout).toContain(`arch=${arch}`);
        expect(pack.stdout).toContain("wixPackagerVersion=");
      }

      const dir = mkdtempSync(path.join(tmpdir(), "imgconvert-msi-cli-"));
      tempDirs.push(dir);
      const stub = path.join(dir, "ImgConvert_0.4.0-alpha.1_arm64_zh-CN.msi");
      writeFileSync(stub, "stub-msi");
      const propCheck = spawnSync(
        process.execPath,
        [
          "scripts/check-windows-msi-properties.mjs",
          "--allow-non-windows",
          "--version=0.4.0-alpha.1",
          stub,
        ],
        { cwd: repoRoot, encoding: "utf8" },
      );
      expect(propCheck.status, propCheck.stderr).toBe(0);
      expect(propCheck.stdout).toContain("Platform=Arm64, LCID=2052");
    },
  );

  it("resets inherited PowerShell 7 PSModulePath before spawning Windows PowerShell 5.1", () => {
    const env = windowsPowerShellEnv(
      { IMGCONVERT_ZIP_SRC: "C:\\tmp\\wix.zip" },
      {
        WINDIR: "C:\\Windows",
        ProgramFiles: "C:\\Program Files",
        psmodulepath:
          "C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
      },
    );
    expect(env.psmodulepath).toBeUndefined();
    expect(env.PSModulePath).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules;C:\\Program Files\\WindowsPowerShell\\Modules",
    );
    expect(env.IMGCONVERT_ZIP_SRC).toBe("C:\\tmp\\wix.zip");
  });

  it("retries transient fetch failures with connection: close and surfaces underlying causes", async () => {
    let calls = 0;
    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const data = await fetchBufferWithRetry("https://example.test/nsis.zip", "NSIS 3.09", {
      baseDelayMs: 1,
      fetchImpl: async (_url: string, init?: { headers?: Record<string, string> }) => {
        calls += 1;
        seenHeaders.push(init?.headers);
        if (calls === 1) {
          throw new TypeError("fetch failed", { cause: new Error("other side closed") });
        }
        return new Response("zip-payload", { status: 200 });
      },
    });
    expect(calls).toBe(2);
    expect(seenHeaders[0]?.connection).toBe("close");
    expect(data.toString("utf8")).toBe("zip-payload");

    await expect(
      fetchBufferWithRetry("https://example.test/fail.zip", "NSIS 3.09", {
        maxAttempts: 2,
        baseDelayMs: 1,
        fetchImpl: async () => {
          throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
        },
      }),
    ).rejects.toThrow(/ECONNRESET/);
  });

  it("parses PE32 and PE32+ regular and delay-load import tables and flags dynamic MSVC/debug CRT DLLs", () => {
    const buildSyntheticPe = ({
      pe64 = true,
      machine = 0x8664,
      imports = [] as string[],
      delayImports = [] as string[],
      importDirSizeOverride = null as number | null,
      delayDirSizeOverride = null as number | null,
      delayAttrs = 1,
    }) => {
      const peOffset = 0x80;
      const optSize = pe64 ? 240 : 224;
      const sectionTableOffset = peOffset + 24 + optSize;
      const rawDataOffset = 0x400;
      const virtualAddress = 0x1000;

      const sectionPayload = Buffer.alloc(0x800, 0);
      let cursor = 0;

      const writeCString = (text: string) => {
        const rva = virtualAddress + cursor;
        cursor += sectionPayload.write(text, cursor, "ascii");
        sectionPayload[cursor] = 0;
        cursor += 1;
        return rva;
      };

      const importNameRvas = imports.map(writeCString);
      const delayNameRvas = delayImports.map(writeCString);

      cursor = (cursor + 15) & ~15;
      const importTableRva = imports.length > 0 ? virtualAddress + cursor : 0;
      for (const nameRva of importNameRvas) {
        sectionPayload.writeUInt32LE(nameRva, cursor + 12);
        cursor += 20;
      }
      if (imports.length > 0) {
        cursor += 20; // null terminator descriptor
      }

      cursor = (cursor + 15) & ~15;
      const delayTableRva = delayImports.length > 0 ? virtualAddress + cursor : 0;
      for (const nameRva of delayNameRvas) {
        sectionPayload.writeUInt32LE(delayAttrs, cursor); // grAttrs bit 0 = RVA
        sectionPayload.writeUInt32LE(nameRva, cursor + 4);
        cursor += 32;
      }
      if (delayImports.length > 0) {
        cursor += 32; // null terminator descriptor
      }

      const buf = Buffer.alloc(rawDataOffset + sectionPayload.length, 0);
      buf.writeUInt16LE(0x5a4d, 0); // MZ
      buf.writeUInt32LE(peOffset, 0x3c);
      buf.writeUInt32LE(0x00004550, peOffset); // PE\0\0
      buf.writeUInt16LE(machine, peOffset + 4);
      buf.writeUInt16LE(1, peOffset + 6); // NumberOfSections
      buf.writeUInt16LE(optSize, peOffset + 20);

      const optOffset = peOffset + 24;
      buf.writeUInt16LE(pe64 ? 0x020b : 0x010b, optOffset);
      buf.writeUInt32LE(rawDataOffset, optOffset + 60); // SizeOfHeaders
      const dataDirCountOffset = optOffset + (pe64 ? 108 : 92);
      const dataDirOffset = optOffset + (pe64 ? 112 : 96);
      buf.writeUInt32LE(16, dataDirCountOffset);
      if (importTableRva) {
        buf.writeUInt32LE(importTableRva, dataDirOffset + 1 * 8);
        buf.writeUInt32LE(
          importDirSizeOverride ?? (imports.length + 1) * 20,
          dataDirOffset + 1 * 8 + 4,
        );
      }
      if (delayTableRva) {
        buf.writeUInt32LE(delayTableRva, dataDirOffset + 13 * 8);
        buf.writeUInt32LE(
          delayDirSizeOverride ?? (delayImports.length + 1) * 32,
          dataDirOffset + 13 * 8 + 4,
        );
      }

      buf.write(".rdata", sectionTableOffset, "ascii");
      buf.writeUInt32LE(sectionPayload.length, sectionTableOffset + 8); // VirtualSize
      buf.writeUInt32LE(virtualAddress, sectionTableOffset + 12); // VirtualAddress
      buf.writeUInt32LE(sectionPayload.length, sectionTableOffset + 16); // SizeOfRawData
      buf.writeUInt32LE(rawDataOffset, sectionTableOffset + 20); // PointerToRawData
      sectionPayload.copy(buf, rawDataOffset);
      return buf;
    };

    const cleanX64 = inspectPeBinary(
      buildSyntheticPe({
        pe64: true,
        machine: 0x8664,
        imports: ["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "d3d11.dll"],
        delayImports: ["dxgi.dll"],
      }),
      "clean-x64.exe",
    );
    expect(cleanX64.arch).toBe("x64");
    expect(cleanX64.format).toBe("PE32+");
    expect(cleanX64.imports).toEqual([
      "KERNEL32.dll",
      "api-ms-win-crt-runtime-l1-1-0.dll",
      "d3d11.dll",
    ]);
    expect(cleanX64.delayImports).toEqual(["dxgi.dll"]);
    expect(cleanX64.forbiddenRuntimeDlls).toEqual([]);

    const dirtyArm64 = inspectPeBinary(
      buildSyntheticPe({
        pe64: true,
        machine: 0xaa64,
        imports: ["KERNEL32.dll", "VCRUNTIME140.dll"],
        delayImports: ["VCRUNTIME140_1.dll", "ucrtbased.dll"],
      }),
      "dirty-arm64.exe",
    );
    expect(dirtyArm64.arch).toBe("arm64");
    expect(dirtyArm64.forbiddenRuntimeDlls).toEqual([
      "ucrtbased.dll",
      "VCRUNTIME140_1.dll",
      "VCRUNTIME140.dll",
    ]);

    const cleanPe32 = inspectPeBinary(
      buildSyntheticPe({
        pe64: false,
        machine: 0x014c,
        imports: ["KERNEL32.dll", "USER32.dll"],
      }),
      "nsis-stub.exe",
    );
    expect(cleanPe32.arch).toBe("x86");
    expect(cleanPe32.format).toBe("PE32");
    expect(cleanPe32.forbiddenRuntimeDlls).toEqual([]);

    expect(
      findForbiddenWindowsRuntimeDlls(["MSVCP140.dll", "api-ms-win-crt-heap-l1-1-0.dll"]),
    ).toEqual(["MSVCP140.dll"]);
    expect(() => inspectPeBinary(Buffer.from("MZshort"), "truncated.exe")).toThrow(
      /not a valid PE executable/,
    );
    expect(() =>
      inspectPeBinary(
        buildSyntheticPe({
          pe64: true,
          machine: 0x8664,
          imports: ["VCRUNTIME140.dll"],
          importDirSizeOverride: 0,
        }),
        "zero-import-size.exe",
      ),
    ).toThrow(/import directory RVA .* with zero size/);
    expect(() =>
      inspectPeBinary(
        buildSyntheticPe({
          pe64: true,
          machine: 0x8664,
          delayImports: ["VCRUNTIME140.dll"],
          delayDirSizeOverride: 0,
        }),
        "zero-delay-size.exe",
      ),
    ).toThrow(/delay-import directory RVA .* with zero size/);
    expect(() =>
      inspectPeBinary(
        buildSyntheticPe({
          pe64: true,
          machine: 0x8664,
          delayImports: ["dxgi.dll"],
          delayAttrs: 0,
        }),
        "pe64-va-delay.exe",
      ),
    ).toThrow(/unsupported non-RVA delay-import descriptor/);
  });

  it("enforces silent NSIS downgrade checks and symmetrical file-association cleanup in installer.nsi", () => {
    const nsisTemplate = readFileSync(
      path.join(repoRoot, "packaging", "windows", "nsis", "installer.nsi"),
      "utf8",
    );
    expect(nsisTemplate.match(/^!include\s+"StrFunc\.nsh"/gmu)?.length).toBe(1);
    expect(nsisTemplate).not.toMatch(/association\.ext\b/u);
    expect(nsisTemplate.match(/\{\{#each\s+association\.extensions\b/gu)?.length).toBe(2);

    const earlyChecksStart = nsisTemplate.indexOf("Section EarlyChecks");
    const earlyChecksEnd = nsisTemplate.indexOf("SectionEnd", earlyChecksStart);
    expect(earlyChecksStart).toBeGreaterThan(-1);
    expect(earlyChecksEnd).toBeGreaterThan(earlyChecksStart);
    const earlyChecksBody = nsisTemplate.slice(earlyChecksStart, earlyChecksEnd);
    expect(earlyChecksBody).toContain("IfSilent 0 silent_downgrades_done");
    expect(earlyChecksBody).toContain('nsis_tauri_utils::SemverCompare "${VERSION}" $R0');
  });

  it("resolves pnpm 12 native executables, JS entrypoints, and Windows shims safely", () => {
    const args = ["run", "release:windows:direct:check"];
    const nodeExecPath = "C:\\Program Files\\nodejs\\node.exe";

    expect(
      resolveWindowsSmokeCommand("pnpm", args, {
        platform: "win32",
        nodeExecPath,
        env: { npm_execpath: "C:\\setup-pnpm\\pnpm@12.25.1\\pnpm.exe" },
        fileExists: () => true,
      }),
    ).toEqual({
      command: "C:\\setup-pnpm\\pnpm@12.25.1\\pnpm.exe",
      args,
      windowsVerbatimArguments: false,
    });

    expect(
      resolveWindowsSmokeCommand("pnpm", args, {
        platform: "linux",
        nodeExecPath: "/usr/bin/node",
        env: { npm_execpath: "/opt/pnpm/pnpm" },
        fileExists: () => true,
      }),
    ).toEqual({
      command: "/opt/pnpm/pnpm",
      args,
      windowsVerbatimArguments: false,
    });

    expect(
      resolveWindowsSmokeCommand("pnpm", args, {
        platform: "win32",
        nodeExecPath,
        env: { npm_execpath: "C:\\setup-pnpm\\pnpm@10.34.9\\bin\\pnpm.cjs" },
        fileExists: () => true,
      }),
    ).toEqual({
      command: nodeExecPath,
      args: ["C:\\setup-pnpm\\pnpm@10.34.9\\bin\\pnpm.cjs", ...args],
      windowsVerbatimArguments: false,
    });

    expect(
      resolveWindowsSmokeCommand("pnpm", ["run", "arg with space"], {
        platform: "win32",
        nodeExecPath,
        env: { npm_execpath: "C:\\Program Files\\pnpm\\pnpm.cmd" },
        fileExists: () => true,
      }),
    ).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\pnpm\\pnpm.cmd" run "arg with space""'],
      windowsVerbatimArguments: true,
    });

    expect(
      resolveWindowsSmokeCommand("pnpm", args, {
        platform: "win32",
        nodeExecPath,
        env: { npm_execpath: "C:\\missing\\pnpm.exe" },
        fileExists: () => false,
      }),
    ).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", '"pnpm run release:windows:direct:check"'],
      windowsVerbatimArguments: true,
    });

    expect(
      resolveWindowsSmokeCommand("pnpm", args, {
        platform: "linux",
        nodeExecPath: "/usr/bin/node",
        env: {},
        fileExists: () => false,
      }),
    ).toEqual({
      command: "pnpm",
      args,
      windowsVerbatimArguments: false,
    });

    expect(() =>
      resolveWindowsSmokeCommand("pnpm", ["run", "bad\nline"], {
        platform: "win32",
        nodeExecPath,
        env: { npm_execpath: "C:\\Program Files\\pnpm\\pnpm.cmd" },
        fileExists: () => true,
      }),
    ).toThrow(/control newlines or NUL bytes/);

    const badBundles = spawnSync(
      process.execPath,
      [
        "scripts/smoke-windows-runtime.mjs",
        "--allow-non-windows",
        "--skip-convert-smoke",
        "--bundles=msi & calc",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(badBundles.status).not.toBe(0);
    expect(badBundles.stderr).toMatch(/unsupported --bundles value/u);
  });
});
