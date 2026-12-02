// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CARGO_PACKAGER_VERSION,
  WINDOWS_IDENTIFIER,
  WINDOWS_MSI_LANGUAGES,
  WINDOWS_PRODUCT_NAME,
  WINDOWS_PUBLISHER,
  WINDOWS_WIX_LOCALE_META,
  buildCargoPackagerConfig,
  deterministicGuidV5,
  ensurePinnedNsisToolset,
  ensurePinnedWixToolset,
  inspectPeBinary,
  renderNativeWixTemplate,
  semverToCargoPackagerWixVersion,
  semverToMsiProductVersion,
  semverToMsiVersionRank,
  stageWixTemplateWithVersionRank,
  windowsArchDescriptor,
  windowsBundleArtifactNames,
} from "./windows-packaging-tools.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const isWindows = os.platform() === "win32";

function parseArgs(argv) {
  const options = {
    profile: "release",
    bundles: ["msi", "nsis"],
    arch: "",
    backend: "auto",
    skipBuild: false,
    allowNonWindows: false,
  };
  for (const arg of argv) {
    if (arg === "--") {
      continue;
    } else if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length);
    } else if (arg.startsWith("--bundles=")) {
      options.bundles = arg
        .slice("--bundles=".length)
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg.startsWith("--arch=")) {
      options.arch = arg.slice("--arch=".length).trim();
    } else if (arg.startsWith("--backend=")) {
      options.backend = arg.slice("--backend=".length).trim().toLowerCase();
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--allow-non-windows") {
      options.allowNonWindows = true;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!["debug", "release"].includes(options.profile)) {
    throw new Error(`unsupported profile: ${options.profile}`);
  }
  if (
    options.bundles.length === 0 ||
    options.bundles.some((bundle) => !["msi", "nsis"].includes(bundle))
  ) {
    throw new Error(`unsupported Windows bundles: ${options.bundles.join(",")}`);
  }
  if (!["auto", "cargo-packager", "native"].includes(options.backend)) {
    throw new Error(`unsupported Windows packaging backend: ${options.backend}`);
  }
  return options;
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function runCommand(command, args, label, extra = {}) {
  console.log(`\n> ${label}`);
  const result = spawnSync(command, args, {
    cwd: extra.cwd ?? repoRoot,
    env: { ...process.env, ...(extra.env ?? {}) },
    stdio: extra.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: extra.capture ? "utf8" : undefined,
  });
  if (result.error) {
    throw new Error(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = extra.capture ? `\n${(result.stderr || result.stdout || "").trim()}` : "";
    throw new Error(`${label} failed with exit code ${result.status ?? 1}${details}`);
  }
  return result;
}

function verifyCargoPackagerVersion() {
  const check = spawnSync("cargo", ["packager", "--version"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (check.error || check.status !== 0) {
    return { available: false, version: "" };
  }
  const output = `${check.stdout ?? ""}${check.stderr ?? ""}`.trim();
  return {
    available: output.includes(CARGO_PACKAGER_VERSION),
    version: output,
  };
}

function findExecutableOnPath(name) {
  const pathValue = String(process.env.Path ?? process.env.PATH ?? "");
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function buildGpuiBinary(profile, arch) {
  const args = [
    "+1.100.1",
    "build",
    "--locked",
    "--manifest-path",
    "apps/gpui/Cargo.toml",
    "-p",
    "imgconvert-gpui",
  ];
  if (profile === "release") {
    args.push("--release");
  }
  const env = {};
  const existingRustflags = process.env.RUSTFLAGS?.trim();
  if (existingRustflags && !existingRustflags.includes("crt-static")) {
    env.RUSTFLAGS = `${existingRustflags} -C target-feature=+crt-static`;
  }
  const targetEnvSuffix = arch.rustTarget.replaceAll("-", "_");
  const toolchainEnvKey = `CMAKE_TOOLCHAIN_FILE_${targetEnvSuffix}`;
  let tempDir = null;
  const ensureTempDir = () => {
    if (!tempDir) {
      tempDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-win-static-crt-"));
    }
    return tempDir;
  };
  if (!process.env[toolchainEnvKey] && !process.env.CMAKE_TOOLCHAIN_FILE) {
    const toolchainPath = path.join(ensureTempDir(), "static-crt.cmake");
    const targetCc = process.env[`CC_${targetEnvSuffix}`]?.trim();
    const targetCxx = process.env[`CXX_${targetEnvSuffix}`]?.trim();
    const lines = [];
    if (targetCc) {
      lines.push(`set(CMAKE_C_COMPILER "${targetCc.replaceAll("\\", "/")}")`);
    }
    if (targetCxx) {
      lines.push(`set(CMAKE_CXX_COMPILER "${targetCxx.replaceAll("\\", "/")}")`);
    }
    lines.push(
      "set(CMAKE_POLICY_DEFAULT_CMP0091 NEW)",
      'set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded" CACHE STRING "" FORCE)',
      "",
    );
    writeFileSync(toolchainPath, lines.join("\n"), "utf8");
    env[toolchainEnvKey] = toolchainPath.replaceAll("\\", "/");
  }
  if (!process.env.IMGCONVERT_REAL_MESON) {
    const realMeson = findExecutableOnPath("meson.exe");
    if (realMeson) {
      const shimDir = path.join(ensureTempDir(), "meson-shim");
      mkdirSync(shimDir, { recursive: true });
      const shimSrc = path.join(shimDir, "meson.rs");
      const shimExe = path.join(shimDir, "meson.exe");
      const escapedMeson = realMeson.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      writeFileSync(
        shimSrc,
        [
          "use std::env;",
          "use std::ffi::OsString;",
          "use std::process::{Command, exit};",
          "fn main() {",
          `    let real = env::var_os("IMGCONVERT_REAL_MESON").unwrap_or_else(|| OsString::from("${escapedMeson}"));`,
          "    let mut args: Vec<OsString> = env::args_os().skip(1).collect();",
          '    let is_setup = args.first().and_then(|s| s.to_str()) == Some("setup");',
          '    let has_vscrt = args.iter().any(|a| a.to_string_lossy().contains("b_vscrt"));',
          "    if is_setup && !has_vscrt {",
          '        args.insert(1, OsString::from("-Db_vscrt=mt"));',
          "    }",
          '    let status = Command::new(&real).args(&args).status().expect("spawn real meson");',
          "    exit(status.code().unwrap_or(1));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      runCommand(
        "rustc",
        ["+1.100.1", "-O", shimSrc, "-o", shimExe],
        "compile Meson -Db_vscrt=mt shim",
      );
      env.IMGCONVERT_REAL_MESON = realMeson;
      const pathKey =
        Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      env[pathKey] = `${shimDir}${path.delimiter}${process.env[pathKey] ?? ""}`;
    }
  }
  try {
    runCommand("cargo", args, `build GPUI Windows binary (${profile})`, { env });
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function cleanBundleOutput(bundleRoot, bundles) {
  for (const bundle of bundles) {
    const dir = path.join(bundleRoot, bundle);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
}

function runCargoPackager({ format, version, arch, binariesDir, stagingOutDir, wixTemplatePath }) {
  const config = buildCargoPackagerConfig({
    format,
    version,
    archOrTarget: arch.arch,
    binariesDir,
    outDir: stagingOutDir,
    repoRoot,
    wixTemplatePath,
  });
  const configPath = path.join(stagingOutDir, `packager-${format}.json`);
  mkdirSync(stagingOutDir, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  runCommand(
    "cargo",
    ["packager", "--config", configPath, "--formats", format, "--target", arch.rustTarget],
    `cargo-packager ${CARGO_PACKAGER_VERSION} (${format}, ${arch.arch})`,
    { cwd: repoRoot },
  );
  return config;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function textToRtf(plainText) {
  const escaped = plainText
    .replaceAll("\\", "\\\\")
    .replaceAll("{", "\\{")
    .replaceAll("}", "\\}")
    .replace(/\r?\n/gu, "\\par ");
  return (
    "{\\rtf1\\ansi\\ansicpg1252\\deff0\\nouicompat\\deflang1033" +
    "{\\fonttbl{\\f0\\fnil\\fcharset0 Calibri;}}\n" +
    "\\pard\\sa200\\sl276\\slmult1\\f0\\fs22\\lang9 " +
    `${escaped}\\par\n}\n`
  );
}

function buildMsiWithNativeWix({ version, arch, wixDir, stagedExe, msiOutDir, workDir }) {
  mkdirSync(workDir, { recursive: true });
  mkdirSync(msiOutDir, { recursive: true });
  const msiVersion = semverToMsiProductVersion(version);
  const templatePath = path.join(repoRoot, "packaging", "windows", "main.wxs");
  const template = stageWixTemplateWithVersionRank(readFileSync(templatePath, "utf8"), version);
  const licenseRtf = path.join(workDir, "LICENSE.rtf");
  writeFileSync(
    licenseRtf,
    textToRtf(readFileSync(path.join(repoRoot, "LICENSE"), "utf8")),
    "utf8",
  );

  const docFiles = [
    { id: "DocLicense", src: path.join(repoRoot, "LICENSE"), name: "LICENSE" },
    { id: "DocNotice", src: path.join(repoRoot, "NOTICE"), name: "NOTICE" },
    {
      id: "DocThirdParty",
      src: path.join(repoRoot, "apps", "gpui", "THIRD_PARTY_LICENSES.md"),
      name: "THIRD_PARTY_LICENSES.md",
    },
  ];
  const resourcesXml = docFiles
    .map(
      (doc) =>
        `<Component Id="${doc.id}" Guid="${deterministicGuidV5(`doc:${doc.name}`)}" Win64="$(var.Win64)" KeyPath="yes"><File Id="File_${doc.id}" Source="${xmlEscape(doc.src)}" Name="${xmlEscape(doc.name)}" /></Component>`,
    )
    .join("\n            ");

  const renderedWxs = renderNativeWixTemplate(template, {
    product_name: WINDOWS_PRODUCT_NAME,
    manufacturer: WINDOWS_PUBLISHER,
    version: msiVersion,
    identifier: WINDOWS_IDENTIFIER,
    path_component_guid: deterministicGuidV5(`${WINDOWS_IDENTIFIER}:main-exe`),
    app_exe_source: xmlEscape(stagedExe),
    icon_path: xmlEscape(path.join(repoRoot, "assets", "brand", "icons", "icon.ico")),
    license: xmlEscape(licenseRtf),
    resources: resourcesXml,
    resource_file_ids: docFiles.map((doc) => doc.id),
  });
  const wxsPath = path.join(workDir, "main.wxs");
  writeFileSync(wxsPath, renderedWxs, "utf8");

  const candle = path.join(wixDir, "candle.exe");
  const light = path.join(wixDir, "light.exe");
  const uiExt = path.join(wixDir, "WixUIExtension.dll");
  const utilExt = path.join(wixDir, "WixUtilExtension.dll");

  runCommand(
    candle,
    [
      "-arch",
      arch.wixArch,
      "-ext",
      uiExt,
      "-ext",
      utilExt,
      "-out",
      path.join(workDir, "main.wixobj"),
      wxsPath,
    ],
    `WiX candle.exe (${arch.wixArch})`,
    { cwd: workDir },
  );

  for (const lang of WINDOWS_MSI_LANGUAGES) {
    const meta = WINDOWS_WIX_LOCALE_META[lang];
    const locFile = path.join(repoRoot, "packaging", "windows", "wix", `${lang}.wxl`);
    const outFile = path.join(
      msiOutDir,
      `${WINDOWS_PRODUCT_NAME}_${version}_${arch.arch}_${lang}.msi`,
    );
    runCommand(
      light,
      [
        "-ext",
        uiExt,
        "-ext",
        utilExt,
        `-cultures:${meta.culture}`,
        "-loc",
        locFile,
        "-out",
        outFile,
        path.join(workDir, "main.wixobj"),
      ],
      `WiX light.exe (${arch.arch}, ${lang})`,
      { cwd: workDir },
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const version = packageJson.version;
  const requestedArch =
    options.arch || process.env.WINDOWS_STORE_PROCESSOR_ARCHITECTURE?.trim() || process.arch;
  const arch = windowsArchDescriptor(requestedArch);
  const msiVersion = semverToMsiProductVersion(version);
  const expectedNames = windowsBundleArtifactNames(version, arch.arch);

  if (!isWindows) {
    if (!options.allowNonWindows) {
      throw new Error(
        "Windows GPUI packaging must run on Windows. Pass --allow-non-windows only for config/template preflight.",
      );
    }
    const wixConfig = buildCargoPackagerConfig({
      format: "wix",
      version,
      archOrTarget: arch.arch,
      binariesDir: path.join(cargoTargetRoot(), options.profile),
      outDir: path.join(cargoTargetRoot(), options.profile, "bundle", "msi"),
      repoRoot,
    });
    const nsisConfig = buildCargoPackagerConfig({
      format: "nsis",
      version,
      archOrTarget: arch.arch,
      binariesDir: path.join(cargoTargetRoot(), options.profile),
      outDir: path.join(cargoTargetRoot(), options.profile, "bundle", "nsis"),
      repoRoot,
    });
    const template = stageWixTemplateWithVersionRank(
      readFileSync(path.join(repoRoot, "packaging", "windows", "main.wxs"), "utf8"),
      version,
    );
    renderNativeWixTemplate(template, {
      product_name: WINDOWS_PRODUCT_NAME,
      manufacturer: WINDOWS_PUBLISHER,
      version: msiVersion,
      identifier: WINDOWS_IDENTIFIER,
      path_component_guid: deterministicGuidV5(`${WINDOWS_IDENTIFIER}:main-exe`),
      app_exe_source: "ImgConvert.exe",
      icon_path: "icon.ico",
      license: "LICENSE.rtf",
      resources: "",
      resource_file_ids: [],
    });
    console.log(
      `preflight ok: version=${version} msiVersion=${msiVersion} wixPackagerVersion=${wixConfig.version} versionRank=${semverToMsiVersionRank(version)} arch=${arch.arch} wixLanguages=${wixConfig.wix.languages.map((l) => l.identifier).join(",")} nsisMode=${nsisConfig.nsis.installMode} outputs=[${[...expectedNames.msi, expectedNames.nsis].join(", ")}]`,
    );
    return;
  }

  if (!options.skipBuild) {
    buildGpuiBinary(options.profile, arch);
  }

  const targetRoot = cargoTargetRoot();
  const profileDir = path.join(targetRoot, options.profile);
  const builtBinary = path.join(profileDir, "imgconvert-gpui.exe");
  if (!existsSync(builtBinary) || statSync(builtBinary).size <= 0) {
    throw new Error(`GPUI Windows binary not found: ${path.relative(repoRoot, builtBinary)}`);
  }
  const peInfo = inspectPeBinary(builtBinary, path.relative(repoRoot, builtBinary));
  if (peInfo.arch !== arch.arch) {
    throw new Error(
      `PE architecture mismatch: expected ${arch.arch}, built binary is ${peInfo.arch}`,
    );
  }
  if (peInfo.forbiddenRuntimeDlls.length > 0) {
    throw new Error(
      `PE runtime dependency violation in ${path.relative(repoRoot, builtBinary)}: forbidden dynamic CRT import(s) [${peInfo.forbiddenRuntimeDlls.join(", ")}] (must link MSVC CRT statically via +crt-static and Meson /MT)`,
    );
  }

  // Keep a capitalized copy matching v0.3.1 shortcuts, check scripts, and cargo-packager output naming.
  const canonicalExe = path.join(profileDir, `${WINDOWS_PRODUCT_NAME}.exe`);
  copyFileSync(builtBinary, canonicalExe);

  const bundleRoot = path.join(profileDir, "bundle");
  cleanBundleOutput(bundleRoot, options.bundles);

  const workDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-windows-pack-"));
  const binariesStageDir = path.join(workDir, "bin");
  mkdirSync(binariesStageDir, { recursive: true });
  const stagedExe = path.join(binariesStageDir, `${WINDOWS_PRODUCT_NAME}.exe`);
  copyFileSync(builtBinary, stagedExe);

  try {
    const packagerProbe = verifyCargoPackagerVersion();
    const useCargoPackagerForMsi =
      options.backend === "cargo-packager" ||
      (options.backend === "auto" && packagerProbe.available);

    if (options.bundles.includes("msi")) {
      const wixDir = await ensurePinnedWixToolset({ forCargoPackager: useCargoPackagerForMsi });
      const msiOutDir = path.join(bundleRoot, "msi");
      let builtViaPackager = false;
      if (useCargoPackagerForMsi) {
        if (!packagerProbe.available) {
          throw new Error(
            `cargo-packager ${CARGO_PACKAGER_VERSION} is required (found: ${packagerProbe.version || "not installed"})`,
          );
        }
        try {
          const wixStageOut = path.join(workDir, "out-wix");
          const stagedTemplate = path.join(workDir, "main.staged.wxs");
          writeFileSync(
            stagedTemplate,
            stageWixTemplateWithVersionRank(
              readFileSync(path.join(repoRoot, "packaging", "windows", "main.wxs"), "utf8"),
              version,
            ),
            "utf8",
          );
          const wixPackagerVersion = semverToCargoPackagerWixVersion(version);
          runCargoPackager({
            format: "wix",
            version,
            arch,
            binariesDir: binariesStageDir,
            stagingOutDir: wixStageOut,
            wixTemplatePath: stagedTemplate,
          });
          for (const lang of WINDOWS_MSI_LANGUAGES) {
            const generated = path.join(
              wixStageOut,
              `${WINDOWS_PRODUCT_NAME}_${wixPackagerVersion}_${arch.arch}_${lang}.msi`,
            );
            if (!existsSync(generated) || statSync(generated).size <= 0) {
              throw new Error(`cargo-packager did not produce ${path.basename(generated)}`);
            }
            const canonical = path.join(
              msiOutDir,
              `${WINDOWS_PRODUCT_NAME}_${version}_${arch.arch}_${lang}.msi`,
            );
            copyFileSync(generated, canonical);
          }
          builtViaPackager = true;
        } catch (error) {
          if (options.backend === "cargo-packager") {
            throw error;
          }
          console.warn(
            `cargo-packager WiX path failed (${error instanceof Error ? error.message : String(error)}); falling back to native WiX 3.14.1 backend`,
          );
        }
      }
      if (!builtViaPackager) {
        buildMsiWithNativeWix({
          version,
          arch,
          wixDir,
          stagedExe,
          msiOutDir,
          workDir: path.join(workDir, "native-wix"),
        });
      }
    }

    if (options.bundles.includes("nsis")) {
      if (!packagerProbe.available) {
        throw new Error(
          `cargo-packager ${CARGO_PACKAGER_VERSION} is required for NSIS packaging (found: ${packagerProbe.version || "not installed"})`,
        );
      }
      await ensurePinnedNsisToolset();
      const nsisStageOut = path.join(workDir, "out-nsis");
      runCargoPackager({
        format: "nsis",
        version,
        arch,
        binariesDir: binariesStageDir,
        stagingOutDir: nsisStageOut,
      });
      const generated = path.join(
        nsisStageOut,
        `${WINDOWS_PRODUCT_NAME}_${version}_${arch.arch}-setup.exe`,
      );
      if (!existsSync(generated) || statSync(generated).size <= 0) {
        throw new Error(`cargo-packager did not produce ${path.basename(generated)}`);
      }
      copyFileSync(
        generated,
        path.join(bundleRoot, "nsis", `${WINDOWS_PRODUCT_NAME}_${version}_${arch.arch}-setup.exe`),
      );
    }

    if (options.bundles.includes("msi") && options.bundles.includes("nsis")) {
      runCommand(
        process.execPath,
        [
          path.join("scripts", "windows-release-assets.mjs"),
          `--bundle-root=${bundleRoot}`,
          `--release-tag=v${version}`,
          `--architecture=${arch.arch}`,
        ],
        "Verify Windows bilingual release asset matrix",
      );
    }

    runCommand(
      process.execPath,
      [
        path.join("scripts", "check-windows-bundle-artifacts.mjs"),
        `--profile=${options.profile}`,
        `--bundles=${options.bundles.join(",")}`,
      ],
      "Verify Windows bundle artifacts and MSI properties",
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function printHelp() {
  console.log(`Usage: node scripts/package-windows-gpui.mjs [options]

Builds pure GPUI unsigned Windows direct installers (bilingual en-US/zh-CN MSI
with v0.3.1 UpgradeCode + ALLUSERS=1, and currentUser bilingual LZMA NSIS EXE).

Options:
  --profile=<release|debug>          Build profile, defaults to release.
  --bundles=<msi,nsis|msi|nsis>      Comma-separated bundles, defaults to msi,nsis.
  --arch=<x64|arm64>                 Target architecture, defaults to host/env.
  --backend=<auto|cargo-packager|native>  MSI backend policy, defaults to auto.
  --skip-build                       Reuse existing imgconvert-gpui.exe binary.
  --allow-non-windows                Run config/template preflight on non-Windows hosts.
`);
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
  main().catch((error) => {
    console.error(
      `package-windows-gpui: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
