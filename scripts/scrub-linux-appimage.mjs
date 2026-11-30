// SPDX-License-Identifier: Apache-2.0

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ensureAppImageRuntime,
  ensureAppImageTool,
  isForbiddenAppImageLibrary,
  linuxArchDescriptor,
} from "./linux-packaging-tools.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");

export function scrubAppDirLibraries(root) {
  const removed = [];
  for (const libSubdir of ["usr/lib", "usr/lib64"]) {
    const libRoot = path.join(root, libSubdir);
    if (!existsSync(libRoot)) {
      continue;
    }
    walkAndScrub(libRoot, root, removed);
  }
  return removed.sort();
}

function walkAndScrub(dir, appDirRoot, removed) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAndScrub(entryPath, appDirRoot, removed);
      continue;
    }
    if ((entry.isFile() || entry.isSymbolicLink()) && isForbiddenAppImageLibrary(entry.name)) {
      rmSync(entryPath, { force: true });
      removed.push(path.relative(appDirRoot, entryPath));
    }
  }
}

export function injectAppStreamMetadata(root) {
  const source = path.join(
    repoRoot,
    "packaging",
    "appimagehub",
    "com.ivmm.imgconvert.metainfo.xml",
  );
  if (!existsSync(source)) {
    throw new Error(`missing AppImage AppStream metadata: ${path.relative(repoRoot, source)}`);
  }
  const destination = path.join(
    root,
    "usr",
    "share",
    "metainfo",
    "com.ivmm.imgconvert.metainfo.xml",
  );
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  return destination;
}

export function normalizeLauncherPermissions(root) {
  for (const relative of ["AppRun", path.join("usr", "bin", "imgconvert")]) {
    const launcher = path.join(root, relative);
    if (!existsSync(launcher)) {
      throw new Error(`missing AppImage launcher: ${path.relative(repoRoot, launcher)}`);
    }
    chmodSync(launcher, 0o755);
  }
}

export async function packAppImage({ appDir, outputArtifact, archOrTarget = "" }) {
  const arch = linuxArchDescriptor(archOrTarget);
  const removed = scrubAppDirLibraries(appDir);
  if (removed.length === 0) {
    console.log("AppImage AppDir scrub: no forbidden host libraries found.");
  } else {
    console.log(`AppImage AppDir scrub removed: ${removed.join(", ")}`);
  }

  injectAppStreamMetadata(appDir);
  normalizeLauncherPermissions(appDir);

  const appImageTool = await ensureAppImageTool(arch.appImageToolArch);
  const runtimeFile = await ensureAppImageRuntime(arch.appImageToolArch);
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "imgconvert-appimage-pack-"));
  const appDirCopy = path.join(tempDir, "ImgConvert.AppDir");
  const stagedOutput = path.join(tempDir, path.basename(outputArtifact));

  try {
    cpSync(appDir, appDirCopy, {
      dereference: false,
      force: true,
      recursive: true,
      verbatimSymlinks: true,
    });
    const result = spawnSync(
      appImageTool,
      ["--no-appstream", "--runtime-file", runtimeFile, appDirCopy, stagedOutput],
      {
        cwd: tempDir,
        encoding: "utf8",
        env: {
          ...process.env,
          APPIMAGE_EXTRACT_AND_RUN: "1",
          ARCH: arch.appImageToolArch,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (result.status !== 0) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      throw new Error(`appimagetool failed with exit code ${result.status}`);
    }
    if (!existsSync(stagedOutput) || statSync(stagedOutput).size <= 0) {
      throw new Error(`appimagetool did not produce ${path.basename(outputArtifact)}`);
    }
    mkdirSync(path.dirname(outputArtifact), { recursive: true });
    copyFileSync(stagedOutput, outputArtifact);
    chmodSync(outputArtifact, 0o755);
    console.log(`AppImage packed: ${path.relative(repoRoot, outputArtifact)}`);
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    const options = { profile: "release", target: "", output: "" };
    for (const arg of process.argv.slice(2)) {
      if (arg === "--") continue;
      if (arg.startsWith("--profile=")) {
        options.profile = arg.slice("--profile=".length);
      } else if (arg.startsWith("--target=")) {
        options.target = arg.slice("--target=".length);
      } else if (arg.startsWith("--output=")) {
        options.output = path.resolve(repoRoot, arg.slice("--output=".length));
      } else {
        throw new Error(`unknown argument: ${arg}`);
      }
    }
    if (!["debug", "release"].includes(options.profile)) {
      throw new Error(`unsupported profile: ${options.profile}`);
    }
    const parts = ["apps", "gpui", "target"];
    if (options.target) parts.push(options.target);
    parts.push(options.profile, "bundle", "appimage");
    const appImageDir = path.join(repoRoot, ...parts);
    const appDir = path.join(appImageDir, "ImgConvert.AppDir");
    if (!existsSync(appDir)) {
      throw new Error(`missing AppDir: ${path.relative(repoRoot, appDir)}`);
    }
    let outputArtifact = options.output;
    if (!outputArtifact) {
      const artifacts = readdirSync(appImageDir)
        .filter((name) => name.endsWith(".AppImage"))
        .map((name) => path.join(appImageDir, name));
      if (artifacts.length !== 1) {
        throw new Error(
          `expected one AppImage under ${path.relative(repoRoot, appImageDir)} or pass --output=<path>`,
        );
      }
      outputArtifact = artifacts[0];
    }
    await packAppImage({
      appDir,
      outputArtifact,
      archOrTarget: options.target || path.basename(outputArtifact),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
