// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- Production MSIX packaging helpers are plain ESM.
const packModule = await import("../scripts/pack-windows-msix.mjs");
const { renderReswXml, stripAutoResourcePackaging } = packModule;

// @ts-expect-error -- Production MSIX smoke helper is plain ESM.
const smokeMsixModule = await import("../scripts/smoke-windows-msix.mjs");
const { msixVirtualizedAppDataDir, verifyMsixVirtualizationPaths } = smokeMsixModule;

// @ts-expect-error -- Production Windows packaging tools are plain ESM.
const toolsModule = await import("../scripts/windows-packaging-tools.mjs");
const { WINDOWS_MSIX_MIN_VERSION, WINDOWS_MSIX_RESOURCE_LANGUAGES } = toolsModule;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packScript = readFileSync(path.join(repoRoot, "scripts", "pack-windows-msix.mjs"), "utf8");
const manifestTemplate = readFileSync(
  path.join(repoRoot, "packaging", "windows", "msix", "AppxManifest.xml.template"),
  "utf8",
);
const msixStrings = JSON.parse(
  readFileSync(path.join(repoRoot, "packaging", "windows", "msix", "strings.json"), "utf8"),
) as Record<string, { AppDisplayName: string; AppDescription: string }>;
const storeWorkflow = readFileSync(
  path.join(repoRoot, ".github", "workflows", "windows-store-release.yml"),
  "utf8",
);

describe("Windows MSIX packaging contract", () => {
  it("round-trips a packed MSIX instead of invoking an unsupported MakeAppx command", () => {
    expect(packScript).toContain("inspectPackedMsix(makeappx, output, manifest, architecture)");
    expect(packScript).toContain('["unpack", "/p", output, "/d", inspectionDir]');
    expect(packScript).not.toContain('["validate", "/p", output]');
    expect(packScript).not.toContain("pnpm tauri build");
  });

  it("checks the packaged identity, executable architecture, MinVersion, resources.pri, and Store assets", () => {
    expect(packScript).toContain("packed MSIX Identity");
    expect(packScript).toContain("packed MSIX ImgConvert.exe architecture");
    expect(packScript).toContain("unpacked MSIX does not contain Store asset");
    expect(packScript).toContain("generateResourcesPri(makepri)");
    expect(packScript).toContain("resources.pri");
  });

  it("declares Windows 10 1903 (10.0.18362.0) MinVersion and all 9 GPUI multilingual resources", () => {
    expect(WINDOWS_MSIX_MIN_VERSION).toBe("10.0.18362.0");
    expect(manifestTemplate).toContain('MinVersion="10.0.18362.0"');
    expect(manifestTemplate).not.toContain('MinVersion="10.0.17763.0"');
    for (const lang of WINDOWS_MSIX_RESOURCE_LANGUAGES as string[]) {
      expect(manifestTemplate).toContain(`<Resource Language="${lang}" />`);
      expect(msixStrings[lang]?.AppDisplayName).toBe("ImgConvert");
      expect(msixStrings[lang]?.AppDescription?.trim().length).toBeGreaterThan(0);
    }
  });

  it("strips autoResourcePackage splits from priconfig.xml and renders valid RESW XML", () => {
    const sample = `<?xml version="1.0"?>
<resources>
  <packaging>
    <autoResourcePackage qualifier="Language"/>
    <autoResourcePackage qualifier="Scale"/>
  </packaging>
  <index root="\\" />
</resources>`;
    const monolithic = stripAutoResourcePackaging(sample);
    expect(monolithic).not.toContain("<packaging>");
    expect(monolithic).not.toContain("autoResourcePackage");
    expect(monolithic).toContain('<index root="\\" />');

    const resw = renderReswXml({ AppDisplayName: "ImgConvert & <Tools>" });
    expect(resw).toContain('name="AppDisplayName"');
    expect(resw).toContain("<value>ImgConvert &amp; &lt;Tools&gt;</value>");
  });

  it("verifies MSIX runFullTrust LocalCache\\Roaming virtualization consistency and rejects split-brain", () => {
    const pfn = "ImgConvert.DevSmoke_abc123";
    const localAppData = "C:\\Users\\runner\\AppData\\Local";
    const roamingAppData = "C:\\Users\\runner\\AppData\\Roaming";
    const virtualDir = msixVirtualizedAppDataDir(localAppData, pfn);
    expect(virtualDir).toBe(
      "C:\\Users\\runner\\AppData\\Local\\Packages\\ImgConvert.DevSmoke_abc123\\LocalCache\\Roaming\\com.ivmm.imgconvert",
    );

    const validReport = {
      event: "settings-paths-smoke",
      appDataDir: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert",
      canonicalAppDataDir: virtualDir,
      settingsFile: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\settings.json",
      canonicalSettingsFile: `${virtualDir}\\settings.json`,
      preGpuiBackupFile:
        "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\settings.json.pre-gpui",
      canonicalPreGpuiBackupFile: `${virtualDir}\\settings.json.pre-gpui`,
      preGpuiBackupExists: true,
      instanceLockFile: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\instance.lock",
      canonicalInstanceLockFile: `${virtualDir}\\instance.lock`,
      instanceLockAcquired: true,
      writeJournalDir: "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\pending-writes",
      canonicalWriteJournalDir: `${virtualDir}\\pending-writes`,
      writeJournalWritable: true,
      settingsFormat: "webp",
      settingsQuality: 77,
      legacySmokeMarker: "v0.3.1-seed",
    };

    const allFour = ["settings.json", "settings.json.pre-gpui", "instance.lock", "pending-writes"];
    expect(
      verifyMsixVirtualizationPaths(validReport, {
        packageFamilyName: pfn,
        localAppData,
        roamingAppData,
        virtualizedFiles: allFour,
        hostFiles: [],
      }),
    ).toEqual({ domain: "virtualized-localcache-roaming", failures: [] });

    // Split-brain across both LocalCache\Roaming and host %APPDATA% must fail.
    const splitBrain = verifyMsixVirtualizationPaths(validReport, {
      packageFamilyName: pfn,
      localAppData,
      roamingAppData,
      virtualizedFiles: allFour,
      hostFiles: ["instance.lock"],
    });
    expect(splitBrain.failures.some((msg: string) => msg.includes("split-brain"))).toBe(true);

    // Split-brain in reported canonical parents must fail.
    const badParent = verifyMsixVirtualizationPaths(
      {
        ...validReport,
        canonicalInstanceLockFile:
          "C:\\Users\\runner\\AppData\\Roaming\\com.ivmm.imgconvert\\instance.lock",
      },
      {
        packageFamilyName: pfn,
        localAppData,
        roamingAppData,
        virtualizedFiles: allFour,
        hostFiles: [],
      },
    );
    expect(badParent.failures.some((msg: string) => msg.includes("split-brain"))).toBe(true);
  });

  it("rejects pre-GPUI legacy tags explicitly and reads pnpm version from packageManager", () => {
    expect(storeWorkflow).toContain("Verify trusted workflow ref");
    expect(storeWorkflow).toContain("Verify GPUI Store release tag");
    expect(storeWorkflow).toContain('Test-Path "apps/gpui/Cargo.toml"');
    expect(storeWorkflow).toContain("persist-credentials: false");
    expect(storeWorkflow).not.toMatch(/pnpm\/action-setup@[^\n]+\n\s+with:\n\s+version:/u);
  });
});
