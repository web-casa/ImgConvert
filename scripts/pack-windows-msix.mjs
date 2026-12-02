// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  WINDOWS_MSIX_MIN_VERSION,
  WINDOWS_MSIX_RESOURCE_LANGUAGES,
  inspectPeBinary,
} from "./windows-packaging-tools.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const isWindows = os.platform() === "win32";

const STORE_ASSETS = [
  { file: "StoreLogo.png", width: 50, height: 50 },
  { file: "Square150x150Logo.png", width: 150, height: 150 },
  { file: "Square44x44Logo.png", width: 44, height: 44 },
];

export function stripAutoResourcePackaging(priConfigXml) {
  return String(priConfigXml).replace(/<packaging>[\s\S]*?<\/packaging>/giu, "");
}

export function renderReswXml(entries) {
  const escape = (value) =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const dataNodes = Object.entries(entries)
    .map(
      ([name, value]) =>
        `  <data name="${escape(name)}" xml:space="preserve">\n    <value>${escape(value)}</value>\n  </data>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<root>
  <resheader name="resmimetype">
    <value>text/microsoft-resx</value>
  </resheader>
  <resheader name="version">
    <value>2.0</value>
  </resheader>
  <resheader name="reader">
    <value>System.Resources.ResXResourceReader, System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089</value>
  </resheader>
  <resheader name="writer">
    <value>System.Resources.ResXResourceWriter, System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089</value>
  </resheader>
${dataNodes}
</root>
`;
}

const options = {
  profile: "release",
  allowNonWindows: false,
  allowMissingStoreEnv: false,
};

const msixRoot = path.join(repoRoot, "apps", "gpui", "target", "windows-msix");
const layoutDir = path.join(msixRoot, "layout");

function main() {
  for (const arg of process.argv.slice(2)) {
    if (arg === "--") {
      continue;
    } else if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length);
    } else if (arg === "--allow-non-windows") {
      options.allowNonWindows = true;
    } else if (arg === "--allow-missing-store-env") {
      options.allowMissingStoreEnv = true;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (!isWindows && !options.allowNonWindows) {
    fail(
      "Windows MSIX packaging must run on Windows. Pass --allow-non-windows only for layout preflight.",
    );
  }
  if (!["debug", "release"].includes(options.profile)) {
    fail(`unsupported profile: ${options.profile}`);
  }
  if (!truthy(process.env.IMGCONVERT_DISABLE_EXTERNAL_CODECS)) {
    fail("MSIX/Store packaging requires IMGCONVERT_DISABLE_EXTERNAL_CODECS=1");
  }
  if (!truthy(process.env.IMGCONVERT_DISABLE_UPDATER)) {
    fail("MSIX/Store packaging requires IMGCONVERT_DISABLE_UPDATER=1");
  }

  runPrepareManifest();
  stageLayout();
  packMsix();
}

function runPrepareManifest() {
  const args = [path.join("scripts", "prepare-windows-msix-release.mjs")];
  if (options.allowNonWindows) {
    args.push("--allow-non-windows");
  }
  if (options.allowMissingStoreEnv) {
    args.push("--allow-missing-store-env");
  }
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) {
    fail(`Store manifest preparation failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`Store manifest preparation failed with exit code ${result.status ?? 1}`);
  }
}

function stageLayout() {
  const manifestPath = path.join(msixRoot, "AppxManifest.xml");
  if (!existsSync(manifestPath)) {
    fail("prepared AppxManifest.xml was not found; manifest preparation did not complete");
  }
  const executable = path.join(cargoTargetRoot(), options.profile, "imgconvert-gpui.exe");
  if (!existsSync(executable)) {
    if (isWindows) {
      fail(
        `${path.relative(repoRoot, executable)} was not found; run cargo build --release --locked --no-default-features --manifest-path apps/gpui/Cargo.toml -p imgconvert-gpui first`,
      );
    }
    console.warn(
      `preflight: ${path.relative(repoRoot, executable)} does not exist on this host; staging manifest/assets only`,
    );
  }

  const manifest = readFileSync(manifestPath, "utf8");
  const manifestArchitecture = manifestIdentityValue(manifest, "ProcessorArchitecture");
  if (!["x64", "arm64"].includes(manifestArchitecture)) {
    fail(`unsupported MSIX manifest processor architecture: ${manifestArchitecture}`);
  }
  if (existsSync(executable)) {
    const executableArchitecture = peProcessorArchitecture(executable);
    if (executableArchitecture !== manifestArchitecture) {
      fail(
        `MSIX architecture mismatch: manifest is ${manifestArchitecture}, but ImgConvert.exe is ${executableArchitecture}`,
      );
    }
    assertCleanPeRuntimeImports(executable, path.relative(repoRoot, executable));
  }

  rmSync(layoutDir, { recursive: true, force: true });
  mkdirSync(path.join(layoutDir, "Assets"), { recursive: true });
  copyFileSync(manifestPath, path.join(layoutDir, "AppxManifest.xml"));
  if (existsSync(executable)) {
    copyFileSync(executable, path.join(layoutDir, "ImgConvert.exe"));
  }
  for (const asset of STORE_ASSETS) {
    const source = path.join(repoRoot, "assets", "brand", "icons", asset.file);
    if (!existsSync(source)) {
      fail(`Store asset ${asset.file} is missing from assets/brand/icons`);
    }
    const size = pngSize(source);
    if (size.width !== asset.width || size.height !== asset.height) {
      fail(
        `Store asset ${asset.file} must be ${asset.width}x${asset.height}, got ${size.width}x${size.height}`,
      );
    }
    copyFileSync(source, path.join(layoutDir, "Assets", asset.file));
  }
  console.log(`staged ${path.relative(repoRoot, layoutDir)}`);
}

function packMsix() {
  if (!isWindows) {
    console.log("preflight complete; makepri.exe and makeappx.exe packaging require Windows.");
    return;
  }
  const stagedExecutable = path.join(layoutDir, "ImgConvert.exe");
  if (!existsSync(stagedExecutable) || statSync(stagedExecutable).size === 0) {
    fail(
      `staged MSIX executable is missing or empty: ${path.relative(repoRoot, stagedExecutable)}`,
    );
  }
  const makeappx = findWindowsSdkTool("makeappx.exe");
  if (!makeappx) {
    fail("makeappx.exe was not found; install the Windows 10/11 SDK before MSIX packaging");
  }
  const makepri = findWindowsSdkTool("makepri.exe");
  if (!makepri) {
    fail("makepri.exe was not found; install the Windows 10/11 SDK before MSIX packaging");
  }
  generateResourcesPri(makepri);

  const manifest = readFileSync(path.join(layoutDir, "AppxManifest.xml"), "utf8");
  const version = manifestIdentityValue(manifest, "Version");
  const architecture = manifestIdentityValue(manifest, "ProcessorArchitecture");
  if (!["x64", "arm64"].includes(architecture)) {
    fail(`unsupported MSIX manifest processor architecture: ${architecture}`);
  }
  mkdirSync(msixRoot, { recursive: true });
  const output = path.join(msixRoot, `ImgConvert_${version}_${architecture}.msix`);
  rmSync(output, { force: true });
  const result = spawnSync(makeappx, ["pack", "/o", "/d", layoutDir, "/p", output], {
    cwd: repoRoot,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) {
    fail(`makeappx.exe pack failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`makeappx.exe pack failed with exit code ${result.status ?? 1}`);
  }
  if (!existsSync(output) || statSync(output).size === 0) {
    fail("makeappx.exe reported success but the .msix artifact is missing or empty");
  }
  inspectPackedMsix(makeappx, makepri, output, manifest, architecture);
  console.log(`packed ${path.relative(repoRoot, output)}`);
}

function decodeXmlEntities(value) {
  return String(value ?? "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/**
 * Verifies a `makepri.exe dump /dt detailed` XML dump proves every declared
 * Store language resolves `AppDisplayName` and `AppDescription` inside the
 * packed monolithic `resources.pri`.
 */
export function verifyPriDumpXml(
  priDumpXml,
  stringsByLanguage,
  languages = WINDOWS_MSIX_RESOURCE_LANGUAGES,
) {
  const failures = [];
  const xml = String(priDumpXml ?? "");
  for (const resourceKey of ["AppDisplayName", "AppDescription"]) {
    const resourceMatch = new RegExp(
      `<NamedResource\\b[^>]*\\bname="${resourceKey}"[^>]*>([\\s\\S]*?)</NamedResource>`,
      "iu",
    ).exec(xml);
    if (!resourceMatch) {
      failures.push(`packed resources.pri is missing NamedResource "${resourceKey}"`);
      continue;
    }
    const block = resourceMatch[1];
    const candidates = new Map();
    const candidatePattern =
      /<Candidate\b[^>]*\bqualifiers="([^"]*)"[^>]*>[\s\S]*?<Value>([\s\S]*?)<\/Value>[\s\S]*?<\/Candidate>/giu;
    let match;
    while ((match = candidatePattern.exec(block)) !== null) {
      const qualifierText = match[1];
      const langMatch = /Language-([A-Za-z0-9-]+)/iu.exec(qualifierText);
      if (langMatch) {
        candidates.set(langMatch[1].toLowerCase(), decodeXmlEntities(match[2]).trim());
      }
    }
    for (const language of languages) {
      const expected = stringsByLanguage?.[language]?.[resourceKey];
      const actual = candidates.get(language.toLowerCase());
      if (!actual) {
        failures.push(
          `packed resources.pri is missing ${resourceKey} candidate for locale ${language}`,
        );
      } else if (expected && actual !== expected) {
        failures.push(
          `packed resources.pri ${resourceKey} (${language}) mismatch: expected "${expected}", got "${actual}"`,
        );
      }
    }
  }
  return failures;
}

function generateResourcesPri(makepri) {
  const stringsPath = path.join(repoRoot, "packaging", "windows", "msix", "strings.json");
  const stringsByLanguage = JSON.parse(readFileSync(stringsPath, "utf8"));
  const priWorkDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-msix-pri-"));
  const priProjectRoot = path.join(priWorkDir, "project");
  const priConfigPath = path.join(priWorkDir, "priconfig.xml");
  const priOutputPath = path.join(layoutDir, "resources.pri");

  try {
    mkdirSync(path.join(priProjectRoot, "Assets"), { recursive: true });
    for (const asset of STORE_ASSETS) {
      copyFileSync(
        path.join(layoutDir, "Assets", asset.file),
        path.join(priProjectRoot, "Assets", asset.file),
      );
    }
    for (const language of WINDOWS_MSIX_RESOURCE_LANGUAGES) {
      const entries = stringsByLanguage[language];
      if (!entries || !entries.AppDisplayName || !entries.AppDescription) {
        fail(`packaging/windows/msix/strings.json is missing localized entries for ${language}`);
      }
      const langDir = path.join(priProjectRoot, "Strings", language);
      mkdirSync(langDir, { recursive: true });
      writeFileSync(path.join(langDir, "Resources.resw"), renderReswXml(entries), "utf8");
    }

    const createConfig = spawnSync(
      makepri,
      ["createconfig", "/cf", priConfigPath, "/dq", "en-US", "/pv", "10.0.0", "/o"],
      { cwd: priWorkDir, env: process.env, stdio: "inherit" },
    );
    if (createConfig.error || createConfig.status !== 0) {
      fail(`makepri.exe createconfig failed (exit ${createConfig.status ?? "error"})`);
    }
    // Strip <packaging> autoResourcePackage splits so a single monolithic
    // resources.pri bundles all declared Store languages cleanly.
    const monolithicConfig = stripAutoResourcePackaging(readFileSync(priConfigPath, "utf8"));
    writeFileSync(priConfigPath, monolithicConfig, "utf8");

    const buildPri = spawnSync(
      makepri,
      [
        "new",
        "/pr",
        priProjectRoot,
        "/cf",
        priConfigPath,
        "/mn",
        path.join(layoutDir, "AppxManifest.xml"),
        "/of",
        priOutputPath,
        "/o",
      ],
      { cwd: priWorkDir, env: process.env, stdio: "inherit" },
    );
    if (buildPri.error || buildPri.status !== 0) {
      fail(`makepri.exe new failed (exit ${buildPri.status ?? "error"})`);
    }
    if (!existsSync(priOutputPath) || statSync(priOutputPath).size <= 0) {
      fail("makepri.exe reported success but resources.pri is missing or empty");
    }
  } finally {
    rmSync(priWorkDir, { recursive: true, force: true });
  }
}

function inspectPackedMsix(makeappx, makepri, output, expectedManifest, expectedArchitecture) {
  // MakeAppx has no `validate` command. Round-tripping the package through its
  // documented `unpack` command verifies that the generated archive can be
  // read, then lets us verify the manifest and executable inside the package.
  const inspectionRoot = mkdtempSync(path.join(os.tmpdir(), "imgconvert-msix-inspection-"));
  const inspectionDir = path.join(inspectionRoot, "unpacked");

  try {
    const unpack = spawnSync(makeappx, ["unpack", "/p", output, "/d", inspectionDir], {
      cwd: repoRoot,
      env: process.env,
      stdio: "inherit",
    });
    if (unpack.error) {
      fail(`makeappx.exe unpack failed to start: ${unpack.error.message}`);
    }
    if (unpack.status !== 0) {
      fail(`makeappx.exe unpack failed with exit code ${unpack.status ?? 1}`);
    }

    const packagedManifestPath = path.join(inspectionDir, "AppxManifest.xml");
    if (!existsSync(packagedManifestPath)) {
      fail("unpacked MSIX does not contain AppxManifest.xml");
    }
    const packagedManifest = readFileSync(packagedManifestPath, "utf8");
    for (const attribute of ["Name", "Publisher", "Version", "ProcessorArchitecture"]) {
      const expected = manifestIdentityValue(expectedManifest, attribute);
      const actual = manifestIdentityValue(packagedManifest, attribute);
      if (actual !== expected) {
        fail(
          `packed MSIX Identity ${attribute} does not match the prepared manifest: expected ${expected}, got ${actual}`,
        );
      }
    }
    if (!packagedManifest.includes(`MinVersion="${WINDOWS_MSIX_MIN_VERSION}"`)) {
      fail(`packed MSIX AppxManifest.xml must declare MinVersion="${WINDOWS_MSIX_MIN_VERSION}"`);
    }
    if (
      !packagedManifest.includes('DisplayName="ms-resource:AppDisplayName"') ||
      !packagedManifest.includes('Description="ms-resource:AppDescription"')
    ) {
      fail(
        "packed MSIX AppxManifest.xml VisualElements must reference ms-resource:AppDisplayName and ms-resource:AppDescription",
      );
    }
    for (const language of WINDOWS_MSIX_RESOURCE_LANGUAGES) {
      if (!packagedManifest.includes(`<Resource Language="${language}" />`)) {
        fail(`packed MSIX AppxManifest.xml is missing <Resource Language="${language}" />`);
      }
    }
    const packagedPri = path.join(inspectionDir, "resources.pri");
    if (!existsSync(packagedPri) || statSync(packagedPri).size <= 0) {
      fail("unpacked MSIX is missing a non-empty resources.pri for multilingual Store resources");
    }
    const priDumpPath = path.join(inspectionRoot, "pri-dump.xml");
    const dump = spawnSync(
      makepri,
      ["dump", "/if", packagedPri, "/of", priDumpPath, "/dt", "detailed", "/o"],
      { cwd: inspectionRoot, env: process.env, stdio: "inherit" },
    );
    if (dump.error || dump.status !== 0 || !existsSync(priDumpPath)) {
      fail(`makepri.exe dump failed on packed resources.pri (exit ${dump.status ?? "error"})`);
    }
    const stringsByLanguage = JSON.parse(
      readFileSync(path.join(repoRoot, "packaging", "windows", "msix", "strings.json"), "utf8"),
    );
    const priFailures = verifyPriDumpXml(readFileSync(priDumpPath, "utf8"), stringsByLanguage);
    if (priFailures.length > 0) {
      fail(
        `packed MSIX resources.pri localization verification failed:\n- ${priFailures.join("\n- ")}`,
      );
    }

    const packagedExecutable = path.join(inspectionDir, "ImgConvert.exe");
    if (!existsSync(packagedExecutable)) {
      fail("unpacked MSIX does not contain ImgConvert.exe");
    }
    const executableArchitecture = peProcessorArchitecture(packagedExecutable);
    if (executableArchitecture !== expectedArchitecture) {
      fail(
        `packed MSIX ImgConvert.exe architecture does not match the manifest: expected ${expectedArchitecture}, got ${executableArchitecture}`,
      );
    }
    for (const peFile of collectPeFiles(inspectionDir)) {
      assertCleanPeRuntimeImports(peFile, `packed MSIX ${path.relative(inspectionDir, peFile)}`);
    }

    for (const asset of STORE_ASSETS) {
      const packagedAsset = path.join(inspectionDir, "Assets", asset.file);
      if (!existsSync(packagedAsset)) {
        fail(`unpacked MSIX does not contain Store asset ${asset.file}`);
      }
      const size = pngSize(packagedAsset);
      if (size.width !== asset.width || size.height !== asset.height) {
        fail(
          `packed Store asset ${asset.file} must be ${asset.width}x${asset.height}, got ${size.width}x${size.height}`,
        );
      }
    }
  } finally {
    rmSync(inspectionRoot, { recursive: true, force: true });
  }
}

function manifestIdentityValue(manifest, attribute) {
  const value = manifest.match(new RegExp(`<Identity[^>]*\\s${attribute}="([^"]+)"`))?.[1];
  if (!value) {
    fail(`could not read Identity ${attribute} from AppxManifest.xml`);
  }
  return value;
}

function peProcessorArchitecture(file) {
  const info = inspectPeBinary(file, path.relative(repoRoot, file));
  if (info.arch === "x64" || info.arch === "arm64") {
    return info.arch;
  }
  fail(
    `${path.relative(repoRoot, file)} uses unsupported PE machine type 0x${info.machine.toString(16).padStart(4, "0")}`,
  );
}

function assertCleanPeRuntimeImports(file, label) {
  const info = inspectPeBinary(file, label);
  if (info.forbiddenRuntimeDlls.length > 0) {
    fail(
      `${label} imports forbidden dynamic MSVC/debug CRT DLL(s): ${info.forbiddenRuntimeDlls.join(", ")} (expected static CRT via +crt-static and Meson /MT)`,
    );
  }
}

function collectPeFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectPeFiles(entryPath));
    } else if (entry.isFile() && /\.(?:exe|dll)$/iu.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

function findWindowsSdkTool(tool) {
  const pathDirs = String(process.env.Path ?? process.env.PATH ?? "").split(path.delimiter);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, tool);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  const kitsRoot = process.env["ProgramFiles(x86)"]
    ? path.join(process.env["ProgramFiles(x86)"], "Windows Kits", "10", "bin")
    : null;
  if (kitsRoot && existsSync(kitsRoot)) {
    const versions = readdirSync(kitsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^10\.\d+\.\d+\.\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    const toolArchitectures = process.arch === "arm64" ? ["arm64", "x64"] : ["x64"];
    for (const version of versions) {
      for (const architecture of toolArchitectures) {
        const candidate = path.join(kitsRoot, version, architecture, tool);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

function pngSize(file) {
  const header = readFileSync(file).subarray(0, 24);
  if (header.length < 24 || header.toString("latin1", 1, 4) !== "PNG") {
    fail(`${path.basename(file)} is not a PNG file`);
  }
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function printHelp() {
  console.log(`Usage: node scripts/pack-windows-msix.mjs [options]

Stages the Store MSIX layout (ImgConvert.exe, AppxManifest.xml, Assets, and
monolithic resources.pri via makepri.exe) and packs it with makeappx.exe. The
release binary must be built first with IMGCONVERT_DISABLE_EXTERNAL_CODECS=1
and IMGCONVERT_DISABLE_UPDATER=1, e.g.:
  cargo +1.100.1 build --release --locked --no-default-features --manifest-path apps/gpui/Cargo.toml -p imgconvert-gpui

Options:
  --profile=<profile>          release or debug, defaults to release.
  --allow-non-windows          Allow non-Windows layout preflight (no makepri/makeappx).
  --allow-missing-store-env    Legacy no-op; committed identity defaults are always used.

Environment:
  IMGCONVERT_DISABLE_EXTERNAL_CODECS=1
  IMGCONVERT_DISABLE_UPDATER=1
  WINDOWS_STORE_IDENTITY_NAME
  WINDOWS_STORE_PUBLISHER
  WINDOWS_STORE_PUBLISHER_DISPLAY_NAME
  WINDOWS_STORE_PROCESSOR_ARCHITECTURE
  WINDOWS_STORE_VERSION
`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main();
}
