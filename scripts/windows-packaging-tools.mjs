// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const CARGO_PACKAGER_VERSION = "0.11.8";
export const WINDOWS_PRODUCT_NAME = "ImgConvert";
export const WINDOWS_PUBLISHER = "ImgConvert contributors";
export const WINDOWS_IDENTIFIER = "com.ivmm.imgconvert";
export const WINDOWS_MSI_UPGRADE_CODE = "ba075ad0-d952-596d-89cd-74db50d2c403";
export const WINDOWS_MSI_ALLUSERS = "1";
export const WINDOWS_MSI_LANGUAGES = Object.freeze(["en-US", "zh-CN"]);
export const WINDOWS_NSIS_LANGUAGES = Object.freeze(["English", "SimpChinese"]);
export const WINDOWS_MSIX_MIN_VERSION = "10.0.18362.0";
export const WINDOWS_MSIX_RESOURCE_LANGUAGES = Object.freeze([
  "en-US",
  "zh-Hans",
  "zh-Hant",
  "ja-JP",
  "ko-KR",
  "de-DE",
  "es-ES",
  "fr-FR",
  "pt-BR",
]);

export const WINDOWS_WIX_VERSION = "3.14.1";
export const WINDOWS_WIX_TOOLSET = Object.freeze({
  url: "https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip",
  sha256: "6ac824e1642d6f7277d0ed7ea09411a508f6116ba6fae0aa5f2c7daa2ff43d31",
  requiredFiles: Object.freeze([
    "candle.exe",
    "candle.exe.config",
    "darice.cub",
    "light.exe",
    "light.exe.config",
    "wconsole.dll",
    "winterop.dll",
    "wix.dll",
    "WixUIExtension.dll",
    "WixUtilExtension.dll",
  ]),
});

export const WINDOWS_NSIS_TOOLSET = Object.freeze({
  nsis: Object.freeze({
    version: "3.09",
    url: "https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.9/nsis-3.09.zip",
    sha256: "f5dc52eef1f3884230520199bac6f36b82d643d86b003ce51bd24b05c6ba7c91",
  }),
  applicationIdPlugin: Object.freeze({
    url: "https://github.com/tauri-apps/binary-releases/releases/download/nsis-plugins-v0/NSIS-ApplicationID.zip",
    sha256: "1c2772b0edfb0f96a7524734d6c8fac1fc011f26221faf88f3ed2c950f0c06c0",
  }),
  tauriUtilsPlugin: Object.freeze({
    version: "0.2.1",
    url: "https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.2.1/nsis_tauri_utils.dll",
    sha256: "0eed48313a7f904d7cc1977b70000ab3f11f18cadc8e6a69b807d288ca71f9db",
  }),
  requiredFiles: Object.freeze([
    "makensis.exe",
    "Bin/makensis.exe",
    "Stubs/lzma-x86-unicode",
    "Stubs/lzma_solid-x86-unicode",
    "Plugins/x86-unicode/ApplicationID.dll",
    "Plugins/x86-unicode/nsis_tauri_utils.dll",
    "Include/MUI2.nsh",
    "Include/FileFunc.nsh",
    "Include/x64.nsh",
    "Include/nsDialogs.nsh",
    "Include/WinMessages.nsh",
  ]),
});

export const WINDOWS_WIX_LOCALE_META = Object.freeze({
  "en-US": Object.freeze({ lcid: "1033", codepage: "1252", culture: "en-us" }),
  "zh-CN": Object.freeze({ lcid: "2052", codepage: "936", culture: "zh-cn;en-us" }),
});

/**
 * Dynamic MSVC / debug CRT runtime DLLs that are NOT guaranteed to exist on a
 * clean Windows 10/11 installation (unlike OS-provided UCRT `api-ms-win-crt-*`
 * / `ucrtbase.dll`). Release and Store binaries must link the MSVC CRT
 * statically (`+crt-static` + Meson `/MT`) and import none of these DLLs.
 */
export const FORBIDDEN_WINDOWS_RUNTIME_DLL_PATTERNS = Object.freeze([
  /^(?:vcruntime|msvcp|concrt|vcomp|mfc|atl)140(?:_\d+)?d?\.dll$/iu,
  /^msvcr\d+d?\.dll$/iu,
  /^msvcp\d+d?\.dll$/iu,
  /^ucrtbased\.dll$/iu,
]);

export function findForbiddenWindowsRuntimeDlls(imports) {
  const seen = new Set();
  for (const dll of imports ?? []) {
    const name = String(dll ?? "").trim();
    if (!name) continue;
    if (FORBIDDEN_WINDOWS_RUNTIME_DLL_PATTERNS.some((pattern) => pattern.test(name))) {
      seen.add(name);
    }
  }
  return [...seen].sort((a, b) => a.localeCompare(b, "en"));
}

/**
 * Parses a Windows PE32 or PE32+ binary (Buffer or file path) with strict
 * bounds checking and returns architecture plus both regular (DataDirectory[1])
 * and delay-load (DataDirectory[13]) imported DLL names.
 */
export function inspectPeBinary(binaryOrPath, label = "PE binary") {
  const binary = Buffer.isBuffer(binaryOrPath) ? binaryOrPath : readFileSync(binaryOrPath);
  const displayLabel = Buffer.isBuffer(binaryOrPath) ? label : String(binaryOrPath);

  if (binary.length < 0x40 || binary.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`${displayLabel} is not a valid PE executable (missing MZ header)`);
  }
  const peOffset = binary.readUInt32LE(0x3c);
  if (peOffset + 24 > binary.length || binary.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error(`${displayLabel} is not a valid PE executable (missing PE header)`);
  }

  const machine = binary.readUInt16LE(peOffset + 4);
  const arch =
    machine === 0x8664
      ? "x64"
      : machine === 0xaa64
        ? "arm64"
        : machine === 0x014c
          ? "x86"
          : `unknown(0x${machine.toString(16).padStart(4, "0")})`;
  const numberOfSections = binary.readUInt16LE(peOffset + 6);
  const sizeOfOptionalHeader = binary.readUInt16LE(peOffset + 20);
  const optOffset = peOffset + 24;
  if (sizeOfOptionalHeader < 2 || optOffset + sizeOfOptionalHeader > binary.length) {
    throw new Error(`${displayLabel} has a truncated PE optional header`);
  }

  const magic = binary.readUInt16LE(optOffset);
  let format;
  let dataDirCountOffset;
  let dataDirOffset;
  let imageBase;
  let sizeOfHeaders;
  if (magic === 0x010b) {
    format = "PE32";
    dataDirCountOffset = optOffset + 92;
    dataDirOffset = optOffset + 96;
    if (sizeOfOptionalHeader < 96) {
      throw new Error(`${displayLabel} has a truncated PE32 optional header`);
    }
    imageBase = BigInt(binary.readUInt32LE(optOffset + 28));
    sizeOfHeaders = binary.readUInt32LE(optOffset + 60);
  } else if (magic === 0x020b) {
    format = "PE32+";
    dataDirCountOffset = optOffset + 108;
    dataDirOffset = optOffset + 112;
    if (sizeOfOptionalHeader < 112) {
      throw new Error(`${displayLabel} has a truncated PE32+ optional header`);
    }
    imageBase = binary.readBigUInt64LE(optOffset + 24);
    sizeOfHeaders = binary.readUInt32LE(optOffset + 60);
  } else {
    throw new Error(
      `${displayLabel} has unsupported PE optional header magic 0x${magic.toString(16).padStart(4, "0")}`,
    );
  }

  const maxDataDirs = Math.floor((optOffset + sizeOfOptionalHeader - dataDirOffset) / 8);
  const numberOfRvaAndSizes = Math.min(binary.readUInt32LE(dataDirCountOffset), maxDataDirs);
  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  if (sectionTableOffset + numberOfSections * 40 > binary.length) {
    throw new Error(`${displayLabel} has a truncated PE section table`);
  }

  const sections = [];
  for (let i = 0; i < numberOfSections; i += 1) {
    const s = sectionTableOffset + i * 40;
    sections.push({
      virtualSize: binary.readUInt32LE(s + 8),
      virtualAddress: binary.readUInt32LE(s + 12),
      sizeOfRawData: binary.readUInt32LE(s + 16),
      pointerToRawData: binary.readUInt32LE(s + 20),
    });
  }

  const rvaToOffset = (rva) => {
    if (!Number.isSafeInteger(rva) || rva <= 0) {
      return null;
    }
    for (const sec of sections) {
      const virtualSpan = Math.max(sec.virtualSize, sec.sizeOfRawData);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + virtualSpan) {
        const delta = rva - sec.virtualAddress;
        if (delta >= sec.sizeOfRawData) {
          return null;
        }
        const fileOffset = sec.pointerToRawData + delta;
        return fileOffset < binary.length ? fileOffset : null;
      }
    }
    if (rva < sizeOfHeaders && rva < binary.length) {
      return rva;
    }
    return null;
  };

  const readCStringAtRva = (rva, context) => {
    const start = rvaToOffset(rva);
    if (start === null) {
      throw new Error(`${displayLabel} has unmapped ${context} RVA 0x${rva.toString(16)}`);
    }
    const limit = Math.min(binary.length, start + 512);
    let end = start;
    while (end < limit && binary[end] !== 0) {
      end += 1;
    }
    if (end >= limit) {
      throw new Error(
        `${displayLabel} has unterminated ${context} DLL name at RVA 0x${rva.toString(16)}`,
      );
    }
    return binary.toString("ascii", start, end);
  };

  const readDataDirectory = (index) => {
    if (index >= numberOfRvaAndSizes) {
      return { rva: 0, size: 0 };
    }
    const base = dataDirOffset + index * 8;
    return {
      rva: binary.readUInt32LE(base),
      size: binary.readUInt32LE(base + 4),
    };
  };

  const imports = [];
  const importDir = readDataDirectory(1);
  if (importDir.rva !== 0 && importDir.size === 0) {
    throw new Error(
      `${displayLabel} has import directory RVA 0x${importDir.rva.toString(16)} with zero size`,
    );
  }
  if (importDir.rva !== 0) {
    const tableOffset = rvaToOffset(importDir.rva);
    if (tableOffset === null) {
      throw new Error(
        `${displayLabel} has unmapped import directory RVA 0x${importDir.rva.toString(16)}`,
      );
    }
    for (let index = 0; index < 4096; index += 1) {
      const desc = tableOffset + index * 20;
      if (desc + 20 > binary.length) {
        throw new Error(`${displayLabel} has truncated import descriptor table`);
      }
      const origFirstThunk = binary.readUInt32LE(desc);
      const timeDateStamp = binary.readUInt32LE(desc + 4);
      const forwarderChain = binary.readUInt32LE(desc + 8);
      const nameRva = binary.readUInt32LE(desc + 12);
      const firstThunk = binary.readUInt32LE(desc + 16);
      if (
        origFirstThunk === 0 &&
        timeDateStamp === 0 &&
        forwarderChain === 0 &&
        nameRva === 0 &&
        firstThunk === 0
      ) {
        break;
      }
      if (nameRva !== 0) {
        imports.push(readCStringAtRva(nameRva, "import"));
      }
    }
  }

  const delayImports = [];
  const delayDir = readDataDirectory(13);
  if (delayDir.rva !== 0 && delayDir.size === 0) {
    throw new Error(
      `${displayLabel} has delay-import directory RVA 0x${delayDir.rva.toString(16)} with zero size`,
    );
  }
  if (delayDir.rva !== 0) {
    const tableOffset = rvaToOffset(delayDir.rva);
    if (tableOffset === null) {
      throw new Error(
        `${displayLabel} has unmapped delay-import directory RVA 0x${delayDir.rva.toString(16)}`,
      );
    }
    for (let index = 0; index < 4096; index += 1) {
      const desc = tableOffset + index * 32;
      if (desc + 32 > binary.length) {
        throw new Error(`${displayLabel} has truncated delay-import descriptor table`);
      }
      const attrs = binary.readUInt32LE(desc);
      const dllNameRaw = binary.readUInt32LE(desc + 4);
      const rvaIAT = binary.readUInt32LE(desc + 12);
      const rvaINT = binary.readUInt32LE(desc + 16);
      if (attrs === 0 && dllNameRaw === 0 && rvaIAT === 0 && rvaINT === 0) {
        break;
      }
      if (dllNameRaw !== 0) {
        const usesRva = (attrs & 1) !== 0;
        if (!usesRva && format !== "PE32") {
          throw new Error(
            `${displayLabel} uses unsupported non-RVA delay-import descriptor in ${format} binary`,
          );
        }
        const nameRva = usesRva ? dllNameRaw : Number(BigInt(dllNameRaw) - imageBase);
        delayImports.push(readCStringAtRva(nameRva, "delay-import"));
      }
    }
  }

  const allImports = [...new Set([...imports, ...delayImports])];
  return {
    arch,
    machine,
    format,
    imports,
    delayImports,
    allImports,
    forbiddenRuntimeDlls: findForbiddenWindowsRuntimeDlls(allImports),
  };
}

const WINDOWS_WIX_VERSION_RANK_PLACEHOLDER = "@@IMGCONVERT_VERSION_RANK@@";

function parseSemverForMsi(semver) {
  if (typeof semver !== "string" || !semver.trim()) {
    throw new Error("release version is required");
  }
  const withoutBuild = semver.trim().split("+", 1)[0];
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(withoutBuild);
  if (!match) {
    throw new Error(`invalid SemVer release version for MSI: ${semver}`);
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (major > 255 || minor > 255 || patch > 65535) {
    throw new Error(
      `MSI ProductVersion bounds exceeded (max 255.255.65535): ${major}.${minor}.${patch}`,
    );
  }
  const pre = match[4];
  if (!pre) {
    return { major, minor, patch, build: 0, rank: 65535 };
  }
  const alpha = /^alpha\.(\d+)$/iu.exec(pre);
  if (alpha) {
    const num = Number.parseInt(alpha[1], 10);
    if (num >= 1 && num <= 999) {
      return { major, minor, patch, build: num, rank: num };
    }
  }
  const beta = /^beta\.(\d+)$/iu.exec(pre);
  if (beta) {
    const num = Number.parseInt(beta[1], 10);
    if (num >= 1 && num <= 999) {
      return { major, minor, patch, build: 1000 + num, rank: 1000 + num };
    }
  }
  const rc = /^rc\.(\d+)$/iu.exec(pre);
  if (rc) {
    const num = Number.parseInt(rc[1], 10);
    if (num >= 1 && num <= 999) {
      return { major, minor, patch, build: 2000 + num, rank: 2000 + num };
    }
  }
  if (/^\d+$/u.test(pre)) {
    const num = Number.parseInt(pre, 10);
    if (num >= 0 && num <= 65534) {
      return { major, minor, patch, build: num, rank: num };
    }
  }
  throw new Error(
    `unsupported SemVer prerelease for deterministic MSI ProductVersion mapping: ${semver}`,
  );
}

/**
 * Maps a SemVer release string to a numeric 4-part Windows Installer
 * ProductVersion (`major.minor.patch.build`, each within MSI integer bounds).
 *
 * Windows Installer only compares `major.minor.patch` for MajorUpgrade; same-triple
 * ordering (e.g. `0.4.0-alpha.1` -> `0.4.0` allowed, `0.4.0` -> `0.4.0-alpha.1`
 * blocked) is enforced by `CURRENT_VERSION_RANK` / `INSTALLED_VERSION_RANK` in
 * `packaging/windows/main.wxs`.
 */
export function semverToMsiProductVersion(semver) {
  const { major, minor, patch, build } = parseSemverForMsi(semver);
  return `${major}.${minor}.${patch}.${build}`;
}

/**
 * Maps a SemVer release string to a valid SemVer string with numeric build
 * metadata (`major.minor.patch+build`) accepted by `cargo-packager 0.11.8`'s
 * `wix::convert_version()` so it emits the exact 4-part MSI ProductVersion.
 */
export function semverToCargoPackagerWixVersion(semver) {
  const { major, minor, patch, build } = parseSemverForMsi(semver);
  return `${major}.${minor}.${patch}+${build}`;
}

/**
 * Returns a fixed-width lexicographically sortable version rank string embedded
 * in the MSI to block downgrades even within the same `major.minor.patch`
 * (which Windows Installer's 3-field MajorUpgrade comparison ignores).
 */
export function semverToMsiVersionRank(semver) {
  const { major, minor, patch, rank } = parseSemverForMsi(semver);
  return [
    `v${String(major).padStart(3, "0")}`,
    String(minor).padStart(3, "0"),
    String(patch).padStart(5, "0"),
    String(rank).padStart(5, "0"),
  ].join(".");
}

export function stageWixTemplateWithVersionRank(templateText, semver) {
  if (!templateText.includes(WINDOWS_WIX_VERSION_RANK_PLACEHOLDER)) {
    throw new Error(
      `WiX template is missing required ${WINDOWS_WIX_VERSION_RANK_PLACEHOLDER} placeholder`,
    );
  }
  return templateText.replaceAll(
    WINDOWS_WIX_VERSION_RANK_PLACEHOLDER,
    semverToMsiVersionRank(semver),
  );
}

export function windowsArchDescriptor(archOrTarget = "") {
  const normalized = String(archOrTarget || process.arch)
    .trim()
    .toLowerCase();
  if (
    normalized === "x64" ||
    normalized === "amd64" ||
    normalized === "x86_64" ||
    normalized.includes("x86_64") ||
    /(?:^|[._/-])x64(?:$|[._/-])/u.test(normalized)
  ) {
    return Object.freeze({
      arch: "x64",
      rustTarget: "x86_64-pc-windows-msvc",
      wixArch: "x64",
      msiPlatform: "x64",
      peMachine: 0x8664,
    });
  }
  if (
    normalized === "arm64" ||
    normalized === "aarch64" ||
    normalized.includes("aarch64") ||
    /(?:^|[._/-])arm64(?:$|[._/-])/u.test(normalized)
  ) {
    return Object.freeze({
      arch: "arm64",
      rustTarget: "aarch64-pc-windows-msvc",
      wixArch: "arm64",
      msiPlatform: "Arm64",
      peMachine: 0xaa64,
    });
  }
  throw new Error(`unsupported Windows architecture or target: ${archOrTarget}`);
}

export function windowsBundleArtifactNames(version, archOrTarget = "") {
  const { arch } = windowsArchDescriptor(archOrTarget);
  return Object.freeze({
    msi: Object.freeze(
      WINDOWS_MSI_LANGUAGES.map((lang) => `${WINDOWS_PRODUCT_NAME}_${version}_${arch}_${lang}.msi`),
    ),
    nsis: `${WINDOWS_PRODUCT_NAME}_${version}_${arch}-setup.exe`,
  });
}

export function normalizeGuid(value) {
  return String(value ?? "")
    .trim()
    .replace(/^\{|\}$/gu, "")
    .toLowerCase();
}

export function sha256FileSync(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function verifyFileSha256(filePath, expectedSha256, label = filePath) {
  if (!existsSync(filePath) || statSync(filePath).size <= 0) {
    throw new Error(`${label} is missing or empty`);
  }
  const actual = sha256FileSync(filePath);
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`);
  }
  return actual;
}

export function cargoPackagerCacheDir(env = process.env) {
  // Matches `dirs::cache_dir().join(".cargo-packager")` inside cargo-packager 0.11.8.
  const localAppData = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
  return path.resolve(path.join(localAppData, ".cargo-packager"));
}

export function cargoPackagerToolsDir({ forCargoPackager = true, env = process.env } = {}) {
  const defaultCache = cargoPackagerCacheDir(env);
  const configured = env.IMGCONVERT_WINDOWS_TOOLS_DIR?.trim();
  if (!configured) {
    return defaultCache;
  }
  const resolvedConfigured = path.resolve(configured);
  if (forCargoPackager) {
    const samePath =
      os.platform() === "win32"
        ? resolvedConfigured.toLowerCase() === defaultCache.toLowerCase()
        : resolvedConfigured === defaultCache;
    if (!samePath) {
      throw new Error(
        `IMGCONVERT_WINDOWS_TOOLS_DIR (${resolvedConfigured}) cannot be honored by cargo-packager ${CARGO_PACKAGER_VERSION}, which always resolves tools from ${defaultCache}; unset IMGCONVERT_WINDOWS_TOOLS_DIR or pass --backend=native for custom WiX tool staging`,
      );
    }
  }
  return resolvedConfigured;
}

export function buildCargoPackagerConfig({
  format,
  version,
  archOrTarget,
  binariesDir,
  outDir,
  repoRoot,
  wixTemplatePath,
}) {
  if (!["wix", "nsis"].includes(format)) {
    throw new Error(`unsupported cargo-packager Windows format: ${format}`);
  }
  const arch = windowsArchDescriptor(archOrTarget);
  const configVersion = format === "wix" ? semverToCargoPackagerWixVersion(version) : version;
  const iconPath = path.join(repoRoot, "assets", "brand", "icons", "icon.ico");
  const licensePath = path.join(repoRoot, "LICENSE");
  const noticePath = path.join(repoRoot, "NOTICE");
  const thirdPartyPath = path.join(repoRoot, "apps", "gpui", "THIRD_PARTY_LICENSES.md");

  const config = {
    name: "imgconvert-gpui",
    productName: WINDOWS_PRODUCT_NAME,
    version: configVersion,
    identifier: WINDOWS_IDENTIFIER,
    publisher: WINDOWS_PUBLISHER,
    description: "Local-first batch image converter",
    homepage: "https://imgconvert.web.casa/",
    copyright: "Copyright (C) 2026 ImgConvert contributors",
    licenseFile: licensePath,
    outDir,
    binariesDir,
    targetTriple: arch.rustTarget,
    formats: [format],
    binaries: [{ path: WINDOWS_PRODUCT_NAME, main: true }],
    icons: [iconPath],
    resources: [
      { src: licensePath, target: "LICENSE" },
      { src: noticePath, target: "NOTICE" },
      { src: thirdPartyPath, target: "THIRD_PARTY_LICENSES.md" },
    ],
    windows: {
      allowDowngrades: false,
    },
  };

  if (format === "wix") {
    config.wix = {
      template: wixTemplatePath ?? path.join(repoRoot, "packaging", "windows", "main.wxs"),
      languages: WINDOWS_MSI_LANGUAGES.map((identifier) => ({
        identifier,
        path: path.join(repoRoot, "packaging", "windows", "wix", `${identifier}.wxl`),
      })),
    };
  } else {
    config.nsis = {
      template: path.join(repoRoot, "packaging", "windows", "nsis", "installer.nsi"),
      installMode: "currentUser",
      languages: [...WINDOWS_NSIS_LANGUAGES],
      displayLanguageSelector: false,
      compression: "lzma",
      installerIcon: iconPath,
    };
  }

  return config;
}

/**
 * Deterministic renderer for `packaging/windows/main.wxs` used by the native
 * WiX 3.14.1 (`candle.exe` + `light.exe`) fallback backend.
 */
export function renderNativeWixTemplate(template, vars) {
  let rendered = template;

  const conditionals = {
    banner_path: Boolean(vars.banner_path),
    dialog_image_path: Boolean(vars.dialog_image_path),
    license: Boolean(vars.license),
    icon_path: Boolean(vars.icon_path),
  };

  for (const [key, truthy] of Object.entries(conditionals)) {
    const ifPattern = new RegExp(`\\{\\{#if ${key}\\}\\}([\\s\\S]*?)\\{\\{/if\\}\\}`, "gu");
    rendered = rendered.replace(ifPattern, (_, body) => (truthy ? body : ""));
    const unlessPattern = new RegExp(
      `\\{\\{#unless ${key}\\}\\}([\\s\\S]*?)\\{\\{/unless\\}\\}`,
      "gu",
    );
    rendered = rendered.replace(unlessPattern, (_, body) => (truthy ? "" : body));
  }

  // Strip unused optional loops when empty (binaries / resource_file_ids).
  rendered = rendered.replace(/\{\{#each binaries as \|bin\| ~?\}\}[\s\S]*?\{\{\/each~?\}\}/gu, "");
  const resourceIds = Array.isArray(vars.resource_file_ids) ? vars.resource_file_ids : [];
  rendered = rendered.replace(
    /\{\{#each resource_file_ids as \|resource_file_id\| ~?\}\}([\s\S]*?)\{\{\/each~?\}\}/gu,
    (_, body) => resourceIds.map((id) => body.replaceAll("{{resource_file_id}}", id)).join(""),
  );

  // Match Handlebars escape semantics (`\\{{expr}}` emits a literal `\` before
  // evaluating `{{expr}}`, whereas single `\{{expr}}` suppresses interpolation)
  // so the native WiX fallback produces single-backslash registry paths.
  rendered = rendered.replace(/\\\\(?=\{\{)/gu, "\\");

  const scalarReplacements = {
    product_name: vars.product_name ?? WINDOWS_PRODUCT_NAME,
    manufacturer: vars.manufacturer ?? WINDOWS_PUBLISHER,
    version: vars.version,
    identifier: vars.identifier ?? WINDOWS_IDENTIFIER,
    path_component_guid: vars.path_component_guid,
    app_exe_source: vars.app_exe_source,
    icon_path: vars.icon_path ?? "",
    license: vars.license ?? "",
    banner_path: vars.banner_path ?? "",
    dialog_image_path: vars.dialog_image_path ?? "",
    resources: vars.resources ?? "",
  };
  for (const [key, value] of Object.entries(scalarReplacements)) {
    rendered = rendered.replaceAll(`{{${key}}}`, String(value));
  }

  const unresolved = rendered.match(/\{\{[^}]+\}\}/gu);
  if (unresolved) {
    throw new Error(`unresolved WiX template token(s): ${unresolved.join(", ")}`);
  }
  return rendered;
}

export function deterministicGuidV5(seed) {
  const hash = createHash("sha1").update(`imgconvert-wix:${seed}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function fetchBufferWithRetry(
  url,
  label,
  { fetchImpl = fetch, maxAttempts = 4, baseDelayMs = 1000 } = {},
) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let retryable = true;
    try {
      // Avoid reusing an idle keep-alive socket that may have been closed by the
      // remote host while a long synchronous tool invocation (e.g. WiX candle/light)
      // blocked the Node event loop.
      const response = await fetchImpl(url, {
        redirect: "follow",
        headers: {
          "user-agent": "imgconvert-windows-packager",
          connection: "close",
        },
      });
      if (response.ok) {
        return Buffer.from(await response.arrayBuffer());
      }
      retryable = response.status === 429 || response.status >= 500;
      lastError = new Error(`failed to download ${label} from ${url}: HTTP ${response.status}`);
    } catch (error) {
      const cause =
        error instanceof Error && error.cause
          ? ` (${error.cause instanceof Error ? error.cause.message : String(error.cause)})`
          : "";
      const message = error instanceof Error ? error.message : String(error);
      lastError = new Error(`failed to download ${label} from ${url}: ${message}${cause}`);
    }
    if (!retryable || attempt === maxAttempts) {
      throw lastError;
    }
    const delayMs = baseDelayMs * 2 ** (attempt - 1);
    console.warn(
      `download ${label} attempt ${attempt}/${maxAttempts} failed (${lastError.message}); retrying in ${delayMs}ms`,
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw lastError ?? new Error(`failed to download ${label} from ${url}`);
}

async function downloadVerifiedFile(url, expectedSha256, destination, label) {
  if (existsSync(destination)) {
    try {
      verifyFileSha256(destination, expectedSha256, label);
      return destination;
    } catch {
      rmSync(destination, { force: true });
    }
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  const buffer = await fetchBufferWithRetry(url, label);
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `${label} download SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
    );
  }
  const tempPath = `${destination}.${process.pid}.tmp`;
  writeFileSync(tempPath, buffer);
  renameSync(tempPath, destination);
  return destination;
}

export function windowsPowerShellEnv(extraEnv = {}, baseEnv = process.env) {
  const env = { ...baseEnv, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") {
      delete env[key];
    }
  }
  // GitHub Actions runs steps under PowerShell 7 (`pwsh`) and exports PS 7's
  // module paths in PSModulePath. When Node spawns Windows PowerShell 5.1
  // (`powershell.exe`), inheriting PS 7 modules breaks Expand-Archive (3-arg
  // ZipFile::ExtractToDirectory) and Security/PKI autoloading.
  const windows = env.WINDIR ?? env.SystemRoot ?? "C:\\Windows";
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  env.PSModulePath = [
    path.win32.join(windows, "System32", "WindowsPowerShell", "v1.0", "Modules"),
    path.win32.join(programFiles, "WindowsPowerShell", "Modules"),
  ].join(";");
  return env;
}

function expandZipOnWindows(archivePath, destinationDir, label) {
  mkdirSync(destinationDir, { recursive: true });
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Expand-Archive -LiteralPath $env:IMGCONVERT_ZIP_SRC -DestinationPath $env:IMGCONVERT_ZIP_DEST -Force",
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      env: windowsPowerShellEnv({
        IMGCONVERT_ZIP_SRC: archivePath,
        IMGCONVERT_ZIP_DEST: destinationDir,
      }),
      stdio: "inherit",
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(`failed to extract ${label}`);
  }
}

/**
 * Pre-stages SHA-256-verified WiX 3.14.1 into `<toolsRoot>/WixTools` so both
 * `cargo-packager 0.11.8` (which otherwise downloads WiX 3.11.2 lacking ARM64)
 * and the native WiX backend execute the exact same pinned WiX 3.14.1 binaries.
 */
export async function ensurePinnedWixToolset(options = {}) {
  const toolsRoot =
    typeof options === "string"
      ? options
      : (options.toolsRoot ??
        cargoPackagerToolsDir({ forCargoPackager: options.forCargoPackager ?? true }));
  const wixDir = path.join(toolsRoot, "WixTools");
  const markerFile = path.join(wixDir, ".imgconvert-wix-version");
  const ready =
    existsSync(markerFile) &&
    readFileSync(markerFile, "utf8").trim() ===
      `${WINDOWS_WIX_VERSION}:${WINDOWS_WIX_TOOLSET.sha256}` &&
    WINDOWS_WIX_TOOLSET.requiredFiles.every((file) => existsSync(path.join(wixDir, file)));
  if (ready) {
    return wixDir;
  }

  const archiveCache = path.join(toolsRoot, "archives", `wix${WINDOWS_WIX_VERSION}-binaries.zip`);
  await downloadVerifiedFile(
    WINDOWS_WIX_TOOLSET.url,
    WINDOWS_WIX_TOOLSET.sha256,
    archiveCache,
    `WiX ${WINDOWS_WIX_VERSION}`,
  );
  rmSync(wixDir, { recursive: true, force: true });
  expandZipOnWindows(archiveCache, wixDir, `WiX ${WINDOWS_WIX_VERSION}`);
  for (const required of WINDOWS_WIX_TOOLSET.requiredFiles) {
    if (!existsSync(path.join(wixDir, required))) {
      throw new Error(`extracted WiX ${WINDOWS_WIX_VERSION} is missing ${required}`);
    }
  }
  writeFileSync(markerFile, `${WINDOWS_WIX_VERSION}:${WINDOWS_WIX_TOOLSET.sha256}\n`, "utf8");
  return wixDir;
}

/**
 * Pre-stages SHA-256-verified NSIS 3.09 + ApplicationID + nsis_tauri_utils into
 * `<toolsRoot>/NSIS` so `cargo-packager 0.11.8` never performs unhashed or
 * SHA-1-only downloads during Windows direct builds.
 */
export async function ensurePinnedNsisToolset(
  toolsRoot = cargoPackagerToolsDir({ forCargoPackager: true }),
) {
  const nsisDir = path.join(toolsRoot, "NSIS");
  const expectedMarker = [
    WINDOWS_NSIS_TOOLSET.nsis.sha256,
    WINDOWS_NSIS_TOOLSET.applicationIdPlugin.sha256,
    WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.sha256,
  ].join(":");
  const markerFile = path.join(nsisDir, ".imgconvert-nsis-manifest");
  const ready =
    existsSync(markerFile) &&
    readFileSync(markerFile, "utf8").trim() === expectedMarker &&
    WINDOWS_NSIS_TOOLSET.requiredFiles.every((file) => existsSync(path.join(nsisDir, file)));
  if (ready) {
    verifyFileSha256(
      path.join(nsisDir, "Plugins", "x86-unicode", "nsis_tauri_utils.dll"),
      WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.sha256,
      "cached nsis_tauri_utils.dll",
    );
    return nsisDir;
  }

  const archivesDir = path.join(toolsRoot, "archives");
  const nsisZip = path.join(archivesDir, `nsis-${WINDOWS_NSIS_TOOLSET.nsis.version}.zip`);
  const appIdZip = path.join(archivesDir, "NSIS-ApplicationID.zip");
  const tauriUtilsDll = path.join(
    archivesDir,
    `nsis_tauri_utils-${WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.version}.dll`,
  );

  await downloadVerifiedFile(
    WINDOWS_NSIS_TOOLSET.nsis.url,
    WINDOWS_NSIS_TOOLSET.nsis.sha256,
    nsisZip,
    `NSIS ${WINDOWS_NSIS_TOOLSET.nsis.version}`,
  );
  await downloadVerifiedFile(
    WINDOWS_NSIS_TOOLSET.applicationIdPlugin.url,
    WINDOWS_NSIS_TOOLSET.applicationIdPlugin.sha256,
    appIdZip,
    "NSIS ApplicationID plugin",
  );
  await downloadVerifiedFile(
    WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.url,
    WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.sha256,
    tauriUtilsDll,
    `nsis_tauri_utils ${WINDOWS_NSIS_TOOLSET.tauriUtilsPlugin.version}`,
  );

  const stageDir = path.join(toolsRoot, `.nsis-stage-${process.pid}`);
  rmSync(stageDir, { recursive: true, force: true });
  rmSync(nsisDir, { recursive: true, force: true });
  try {
    expandZipOnWindows(nsisZip, stageDir, `NSIS ${WINDOWS_NSIS_TOOLSET.nsis.version}`);
    const extractedRoot = path.join(stageDir, `nsis-${WINDOWS_NSIS_TOOLSET.nsis.version}`);
    renameSync(extractedRoot, nsisDir);

    const pluginsDir = path.join(nsisDir, "Plugins");
    const unicodePluginsDir = path.join(pluginsDir, "x86-unicode");
    mkdirSync(unicodePluginsDir, { recursive: true });
    expandZipOnWindows(appIdZip, pluginsDir, "NSIS ApplicationID plugin");
    copyFileSync(
      path.join(pluginsDir, "ReleaseUnicode", "ApplicationID.dll"),
      path.join(unicodePluginsDir, "ApplicationID.dll"),
    );
    copyFileSync(tauriUtilsDll, path.join(unicodePluginsDir, "nsis_tauri_utils.dll"));

    for (const required of WINDOWS_NSIS_TOOLSET.requiredFiles) {
      if (!existsSync(path.join(nsisDir, required))) {
        throw new Error(`staged NSIS toolset is missing ${required}`);
      }
    }
    writeFileSync(markerFile, `${expectedMarker}\n`, "utf8");
    return nsisDir;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
