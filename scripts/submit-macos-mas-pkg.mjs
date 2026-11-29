// SPDX-License-Identifier: Apache-2.0

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const API_KEY_ID_PATTERN = /^[A-Z0-9]{8,20}$/;

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    main();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  if (process.platform !== "darwin") {
    throw new Error("Mac App Store validation and upload require macOS");
  }

  const pkg = options.pkg ? path.resolve(options.pkg) : findMasPkg(options.target);
  requirePkg(pkg);
  const credentials = appStoreCredentials(process.env);
  const auth = prepareAltoolAuth(credentials, process.env);

  try {
    runAltool("validate", pkg, credentials, auth.env);
    console.log(`ok ${path.relative(repoRoot, pkg)} validated by App Store Connect`);

    if (options.upload) {
      runAltool("upload", pkg, credentials, auth.env);
      console.log(`ok ${path.relative(repoRoot, pkg)} uploaded to App Store Connect`);
    }
  } finally {
    auth.cleanup();
  }
}

function parseOptions(args) {
  const options = { help: false, pkg: null, target: "", upload: false };
  for (const arg of args) {
    if (arg === "--") {
      continue;
    } else if (arg.startsWith("--pkg=")) {
      options.pkg = requiredText(arg.slice("--pkg=".length), "package path");
    } else if (arg.startsWith("--target=")) {
      options.target = validateTarget(arg.slice("--target=".length));
    } else if (arg === "--upload") {
      options.upload = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function appStoreCredentials(env) {
  const apiKey = optionalText(env.APPLE_API_KEY, "APPLE_API_KEY");
  const apiIssuer = optionalText(env.APPLE_API_ISSUER, "APPLE_API_ISSUER");
  if (apiKey || apiIssuer) {
    const validatedKey = requiredText(apiKey, "APPLE_API_KEY");
    if (!API_KEY_ID_PATTERN.test(validatedKey)) {
      throw new Error("APPLE_API_KEY must contain only uppercase alphanumeric key ID characters");
    }
    return {
      mode: "api-key",
      apiKey: validatedKey,
      apiIssuer: requiredText(apiIssuer, "APPLE_API_ISSUER"),
      apiKeysDir: optionalText(env.API_PRIVATE_KEYS_DIR, "API_PRIVATE_KEYS_DIR"),
      apiKeyPath: optionalText(env.APPLE_API_KEY_PATH, "APPLE_API_KEY_PATH"),
      provider: null,
    };
  }
  return {
    mode: "apple-id",
    appleId: requiredText(env.APPLE_ID, "APPLE_ID"),
    password: requiredText(env.APPLE_PASSWORD, "APPLE_PASSWORD"),
    provider: optionalText(env.APPLE_PROVIDER_SHORT_NAME, "APPLE_PROVIDER_SHORT_NAME"),
  };
}

// Apple TN3147: altool resolves App Store Connect API keys by locating
// AuthKey_<key-id>.p8 under API_PRIVATE_KEYS_DIR or its standard search paths.
function prepareAltoolAuth(credentials, env = process.env) {
  if (credentials.mode !== "api-key") {
    return { env: { ...env }, cleanup: () => {} };
  }
  const keyFilename = `AuthKey_${credentials.apiKey}.p8`;
  if (credentials.apiKeysDir) {
    const keyFile = path.join(path.resolve(credentials.apiKeysDir), keyFilename);
    if (!isNonEmptyFile(keyFile)) {
      throw new Error(
        `missing App Store Connect private key ${keyFilename} in API_PRIVATE_KEYS_DIR`,
      );
    }
    return {
      env: { ...env, API_PRIVATE_KEYS_DIR: path.resolve(credentials.apiKeysDir) },
      cleanup: () => {},
    };
  }
  if (credentials.apiKeyPath) {
    const sourceKey = path.resolve(credentials.apiKeyPath);
    if (!isNonEmptyFile(sourceKey)) {
      throw new Error(`APPLE_API_KEY_PATH does not exist or is empty: ${sourceKey}`);
    }
    const stagingDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-altool-keys-"));
    chmodSync(stagingDir, 0o700);
    const stagedKey = path.join(stagingDir, keyFilename);
    copyFileSync(sourceKey, stagedKey);
    chmodSync(stagedKey, 0o600);
    return {
      env: { ...env, API_PRIVATE_KEYS_DIR: stagingDir },
      cleanup: () => rmSync(stagingDir, { recursive: true, force: true }),
    };
  }
  const home = env.HOME || os.homedir();
  const defaultSearchDirs = [
    path.join(repoRoot, "private_keys"),
    path.join(home, "private_keys"),
    path.join(home, ".private_keys"),
    path.join(home, ".appstoreconnect", "private_keys"),
  ];
  const found = defaultSearchDirs.find((dir) => isNonEmptyFile(path.join(dir, keyFilename)));
  if (!found) {
    throw new Error(
      `missing App Store Connect private key ${keyFilename}; set API_PRIVATE_KEYS_DIR or APPLE_API_KEY_PATH`,
    );
  }
  return { env: { ...env }, cleanup: () => {} };
}

function buildAltoolArgs(mode, pkg, credentials) {
  if (!["validate", "upload"].includes(mode)) {
    throw new Error(`unsupported App Store operation: ${mode}`);
  }
  const operation = mode === "validate" ? "--validate-app" : "--upload-app";
  if (credentials.mode === "api-key" || (credentials.apiKey && credentials.apiIssuer)) {
    return [
      "altool",
      operation,
      "-f",
      pkg,
      "-t",
      "macos",
      "--apiKey",
      credentials.apiKey,
      "--apiIssuer",
      credentials.apiIssuer,
      "--output-format",
      "xml",
    ];
  }
  const args = [
    "altool",
    operation,
    "-f",
    pkg,
    "-t",
    "macos",
    "-u",
    credentials.appleId,
    "-p",
    "@env:APPLE_PASSWORD",
    "--output-format",
    "xml",
  ];
  if (credentials.provider) args.push("--asc-provider", credentials.provider);
  return args;
}

function runAltool(mode, pkg, credentials, env) {
  console.log(`> xcrun altool ${mode} (credentials redacted)`);
  const result = spawnSync("xcrun", buildAltoolArgs(mode, pkg, credentials), {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    timeout: 30 * 60 * 1000,
  });
  if (result.error) {
    throw new Error(`altool ${mode} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`altool ${mode} failed with exit code ${result.status ?? 1}`);
  }
}

function findMasPkg(target, rootDir = repoRoot, targetRoot = cargoTargetRoot()) {
  const packageVersion = JSON.parse(
    readFileSync(path.join(rootDir, "package.json"), "utf8"),
  ).version;
  const expectedName = `ImgConvert_${packageVersion}_mas.pkg`;
  const searchDirs = target
    ? [path.join(targetRoot, target, "release", "bundle", "pkg")]
    : [path.join(targetRoot, "release", "bundle", "pkg"), path.join(rootDir, "dist")];
  const candidates = [];
  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry === expectedName) {
        candidates.push(path.join(dir, entry));
      }
    }
  }
  if (candidates.length !== 1) {
    const locations = searchDirs.map((dir) => path.relative(rootDir, dir)).join(" or ");
    throw new Error(
      `expected exactly one ${expectedName} under ${locations} (found ${candidates.length}); pass --pkg=<path> explicitly`,
    );
  }
  return candidates[0];
}

function requirePkg(pkg) {
  if (path.extname(pkg).toLowerCase() !== ".pkg") {
    throw new Error(`App Store artifact must be a .pkg: ${pkg}`);
  }
  if (!isNonEmptyFile(pkg)) {
    throw new Error(`missing or empty App Store .pkg: ${pkg}`);
  }
}

function isNonEmptyFile(filePath) {
  if (!existsSync(filePath)) return false;
  const details = statSync(filePath);
  return details.isFile() && details.size > 0;
}

function requiredText(value, label) {
  const text = optionalText(value, label);
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function optionalText(value, label) {
  const text = String(value ?? "").trim();
  if (text.length > 512 || /[\r\n\0]/.test(text)) {
    throw new Error(`${label} contains unsupported characters`);
  }
  return text || null;
}

function validateTarget(value) {
  const target = requiredText(value, "target");
  if (!["aarch64-apple-darwin", "x86_64-apple-darwin", "universal-apple-darwin"].includes(target)) {
    throw new Error(`unsupported macOS target: ${target}`);
  }
  return target;
}

function cargoTargetRoot() {
  return process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "apps", "gpui", "target");
}

function printHelp() {
  console.log(`Usage: node scripts/submit-macos-mas-pkg.mjs [options]

Validates a signed Mac Installer Distribution .pkg with App Store Connect.
Validation is the default and never uploads a build.

Options:
  --pkg=<path>       Exact MAS .pkg emitted by scripts/package-gpui-macos.sh.
  --target=<target>  Optional macOS target subdirectory for default package lookup.
  --upload           Upload only after validation succeeds.
  --help             Show this help.

Environment (App Store Connect API key — preferred):
  APPLE_API_KEY                  App Store Connect API Key ID.
  APPLE_API_ISSUER               App Store Connect API Issuer UUID.
  API_PRIVATE_KEYS_DIR           Directory containing AuthKey_<APPLE_API_KEY>.p8.
  APPLE_API_KEY_PATH             Alternative single .p8 path (staged automatically).

Environment (Apple ID fallback):
  APPLE_ID                       App Store Connect Apple ID.
  APPLE_PASSWORD                 App-specific password (passed via @env:APPLE_PASSWORD).
  APPLE_PROVIDER_SHORT_NAME      Optional provider short name.
`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

export { appStoreCredentials, buildAltoolArgs, findMasPkg, parseOptions, prepareAltoolAuth };
