// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  assertAllowedUpdateUrl,
  assertTrustedSignatureMetadata,
} from "./gpui-updater-manifest.mjs";
import {
  ensureMinisign,
  linuxArchDescriptor,
  linuxBundleArtifactNames,
} from "./linux-packaging-tools.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");

export function resolveUpdaterPubkey(env = process.env) {
  if (
    Object.hasOwn(env, "IMGCONVERT_UPDATER_PUBKEY") &&
    env.IMGCONVERT_UPDATER_PUBKEY !== undefined
  ) {
    const primary = env.IMGCONVERT_UPDATER_PUBKEY.trim();
    if (!primary) {
      throw new Error(
        "IMGCONVERT_UPDATER_PUBKEY is set but empty; refusing to fall back to TAURI_UPDATER_PUBKEY",
      );
    }
    return primary;
  }
  if (env.IMGCONVERT_UPDATER_PUBKEY_PATH?.trim()) {
    return readFileSync(path.resolve(env.IMGCONVERT_UPDATER_PUBKEY_PATH.trim()), "utf8").trim();
  }
  if (env.TAURI_UPDATER_PUBKEY?.trim()) {
    return env.TAURI_UPDATER_PUBKEY.trim();
  }
  if (env.TAURI_UPDATER_PUBKEY_PATH?.trim()) {
    return readFileSync(path.resolve(env.TAURI_UPDATER_PUBKEY_PATH.trim()), "utf8").trim();
  }
  throw new Error("IMGCONVERT_UPDATER_PUBKEY (or TAURI_UPDATER_PUBKEY) is required");
}

export function resolveUpdaterEndpoint(env = process.env) {
  let raw = env.IMGCONVERT_UPDATER_ENDPOINT?.trim() ?? "";
  if (!raw && env.TAURI_UPDATER_ENDPOINTS?.trim()) {
    const parsed = JSON.parse(env.TAURI_UPDATER_ENDPOINTS);
    if (!Array.isArray(parsed) || parsed.length === 0 || typeof parsed[0] !== "string") {
      throw new Error("TAURI_UPDATER_ENDPOINTS must be a non-empty JSON array of URLs");
    }
    raw = parsed[0].trim();
  }
  if (!raw) {
    throw new Error("IMGCONVERT_UPDATER_ENDPOINT (or TAURI_UPDATER_ENDPOINTS) is required");
  }
  const url = assertAllowedUpdateUrl(raw);
  if (url.search || !url.pathname.endsWith("/latest-v2.json")) {
    throw new Error("Updater endpoint must end with /latest-v2.json without query parameters");
  }
  return url.href;
}

export function resolveSigningPrivateKey(env = process.env) {
  let raw =
    env.IMGCONVERT_SIGNING_PRIVATE_KEY?.trim() || env.TAURI_SIGNING_PRIVATE_KEY?.trim() || "";
  if (!raw) {
    const keyPath =
      env.IMGCONVERT_SIGNING_PRIVATE_KEY_PATH?.trim() ||
      env.TAURI_SIGNING_PRIVATE_KEY_PATH?.trim() ||
      "";
    if (keyPath) {
      raw = readFileSync(path.resolve(keyPath), "utf8").trim();
    }
  }
  if (!raw) {
    throw new Error("IMGCONVERT_SIGNING_PRIVATE_KEY (or TAURI_SIGNING_PRIVATE_KEY) is required");
  }
  // Support both raw Minisign secret key text and outer base64-wrapped text (matching Tauri secrets).
  if (raw.startsWith("untrusted comment:")) {
    return `${raw.trimEnd()}\n`;
  }
  const decoded = Buffer.from(raw, "base64").toString("utf8").trim();
  if (!decoded.startsWith("untrusted comment:")) {
    throw new Error(
      "Signing private key is neither raw Minisign text nor base64-wrapped Minisign text",
    );
  }
  return `${decoded}\n`;
}

export function buildTrustedComment({ artifactName, version, target, timestampSeconds }) {
  const timestamp = timestampSeconds ?? Math.floor(Date.now() / 1000);
  return `timestamp:${timestamp}\tfile:${artifactName}\tversion=${version}\ttarget=${target}\tformat=appimage`;
}

export async function signAppImageWithMinisign({
  artifactPath,
  version,
  target,
  privateKeyText,
  password = "",
  minisignBin,
}) {
  const bin = minisignBin || (await ensureMinisign(target));
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-minisign-sign-"));
  const keyFile = path.join(tempDir, "updater.key");
  const rawSigFile = path.join(tempDir, "artifact.minisig");
  try {
    writeFileSync(keyFile, privateKeyText, { mode: 0o600 });
    const trustedComment = buildTrustedComment({
      artifactName: path.basename(artifactPath),
      version,
      target,
    });
    const signResult = spawnSync(
      bin,
      ["-S", "-H", "-s", keyFile, "-t", trustedComment, "-m", artifactPath, "-x", rawSigFile],
      {
        encoding: "utf8",
        input: `${password}\n`,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    if (signResult.status !== 0) {
      const details = `${signResult.stdout ?? ""}\n${signResult.stderr ?? ""}`.trim();
      throw new Error(`minisign signing failed (exit ${signResult.status}): ${details}`);
    }
    const rawSig = readFileSync(rawSigFile, "utf8").trimEnd();
    const encodedSig = Buffer.from(`${rawSig}\n`, "utf8").toString("base64");
    assertTrustedSignatureMetadata(encodedSig, {
      version,
      target,
      format: "appimage",
    });
    const sigPath = `${artifactPath}.sig`;
    writeFileSync(sigPath, `${encodedSig}\n`, "utf8");
    return { sigPath, encodedSig };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const options = { profile: "release", target: "", skipBuild: false };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--") continue;
    if (arg.startsWith("--profile=")) {
      options.profile = arg.slice("--profile=".length);
    } else if (arg.startsWith("--target=")) {
      options.target = arg.slice("--target=".length);
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!["debug", "release"].includes(options.profile)) {
    throw new Error(`unsupported profile: ${options.profile}`);
  }

  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const version = packageJson.version;
  const arch = linuxArchDescriptor(options.target || process.arch);
  const pubkey = resolveUpdaterPubkey(process.env);
  const endpoint = resolveUpdaterEndpoint(process.env);
  const privateKeyText = resolveSigningPrivateKey(process.env);
  const password =
    process.env.IMGCONVERT_SIGNING_PRIVATE_KEY_PASSWORD ??
    process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??
    "";
  const artifactBaseUrl = (
    process.env.IMGCONVERT_UPDATER_ARTIFACT_BASE_URL ??
    process.env.TAURI_UPDATER_ARTIFACT_BASE_URL ??
    ""
  )
    .trim()
    .replace(/\/+$/u, "");

  const buildEnv = {
    ...process.env,
    IMGCONVERT_UPDATER_ENDPOINT: endpoint,
    IMGCONVERT_UPDATER_PUBKEY: pubkey,
  };
  delete buildEnv.IMGCONVERT_DISABLE_UPDATER;

  const packageArgs = [
    "scripts/package-linux-gpui.mjs",
    `--profile=${options.profile}`,
    "--bundles=appimage",
    "--features=updater",
    ...(options.target ? [`--target=${options.target}`] : []),
    ...(options.skipBuild ? ["--skip-build"] : []),
  ];
  const packResult = spawnSync(process.execPath, packageArgs, {
    cwd: repoRoot,
    env: buildEnv,
    stdio: "inherit",
  });
  if (packResult.status !== 0) {
    throw new Error(`package-linux-gpui.mjs failed with exit code ${packResult.status}`);
  }

  const bundleRoot = path.join(
    repoRoot,
    "apps",
    "gpui",
    "target",
    ...(options.target ? [options.target] : []),
    options.profile,
    "bundle",
  );
  const artifactName = linuxBundleArtifactNames(version, arch.rustTarget).appimage;
  const artifactPath = path.join(bundleRoot, "appimage", artifactName);
  if (!existsSync(artifactPath) || statSync(artifactPath).size <= 0) {
    throw new Error(`built updater AppImage missing: ${path.relative(repoRoot, artifactPath)}`);
  }

  const { sigPath, encodedSig } = await signAppImageWithMinisign({
    artifactPath,
    version,
    target: arch.updaterTarget,
    privateKeyText,
    password,
  });

  const verify = spawnSync(
    "cargo",
    [
      "+1.100.1",
      "run",
      "--locked",
      "--quiet",
      "--manifest-path",
      "tools/updater-signature-verifier/Cargo.toml",
      "--",
      `--bundle-root=${path.join(bundleRoot, "appimage")}`,
      `--expected-version=${version}`,
      `--expected-target=${arch.updaterTarget}`,
      "--expected-format=appimage",
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, IMGCONVERT_UPDATER_PUBKEY: pubkey },
      stdio: "inherit",
    },
  );
  if (verify.status !== 0) {
    throw new Error("updater-signature-verifier rejected the signed AppImage");
  }

  const checksumRows = [artifactPath, sigPath].map((file) => {
    const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
    return `${hash}  ${path.relative(bundleRoot, file)}`;
  });
  writeFileSync(path.join(bundleRoot, "SHA256SUMS"), `${checksumRows.join("\n")}\n`, "utf8");

  if (artifactBaseUrl) {
    const artifactUrl = assertAllowedUpdateUrl(
      `${artifactBaseUrl}/${encodeURIComponent(artifactName)}`,
    );
    const updaterDir = path.join(repoRoot, "target", "updater");
    mkdirSync(updaterDir, { recursive: true });
    const manifestInput = {
      version,
      minimum_system_version: {
        linux: "0",
        macos: "12.0",
        windows: "10.0.18362",
      },
      platforms: {
        [arch.updaterTarget]: {
          url: artifactUrl.href,
          signature: encodedSig,
          format: "appimage",
        },
      },
    };
    writeFileSync(
      path.join(updaterDir, "input.json"),
      `${JSON.stringify(manifestInput, null, 2)}\n`,
      "utf8",
    );
  }

  console.log(
    `Signed and verified GPUI updater AppImage: ${path.relative(repoRoot, artifactPath)} (${arch.updaterTarget})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    await main();
  } catch (error) {
    console.error(
      `release-linux-updater: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
