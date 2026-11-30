// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeAssets,
  githubApi,
  parseArguments,
  releaseRepository,
  releaseSnapshot,
  resolveDraftRelease,
  run,
  validateReleaseTag,
  verifyUnchangedRelease,
} from "./github-release-client.mjs";
import {
  parseChecksumManifest,
  refreshGithubReleaseChecksums,
  verifyChecksumManifestEntries,
  verifyGithubReleaseChecksums,
} from "./refresh-github-release-checksums.mjs";

const DEFAULT_MAX_CHECKSUM_RETRIES = 3;

function readSafeChecksumFile(directory) {
  const checksumPath = path.join(directory, "SHA256SUMS");
  if (!existsSync(checksumPath)) {
    throw new Error("missing SHA256SUMS");
  }
  const stat = lstatSync(checksumPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
    throw new Error("SHA256SUMS must be a non-empty regular file");
  }
  return readFileSync(checksumPath, "utf8");
}

// Verify existing draft continuity before appending or resuming an interrupted
// upload. Previously committed assets (covered by SHA256SUMS) must match their
// digests verbatim; any staged addition already present on the draft from an
// interrupted attempt is allowed ONLY when it is not yet in SHA256SUMS and its
// bytes match the local staged file bit-for-bit.
export async function inspectExistingDraftState(existingDir, additions) {
  const oldSumsText = readSafeChecksumFile(existingDir);
  const oldManifest = parseChecksumManifest(oldSumsText);
  const additionsByName = new Map(additions.map((asset) => [asset.name, asset]));

  for (const asset of additions) {
    if (oldManifest.has(asset.name)) {
      throw new Error(`Release already committed ${asset.name} in SHA256SUMS`);
    }
  }

  const downloaded = await describeAssets(existingDir);
  const priorAssets = [];
  const retainedAdditions = [];
  for (const asset of downloaded) {
    const staged = additionsByName.get(asset.name);
    if (staged) {
      if (asset.size !== staged.size || asset.sha256 !== staged.sha256) {
        throw new Error(`Retained partial release asset bytes mismatch: ${asset.name}`);
      }
      retainedAdditions.push(asset);
    } else {
      priorAssets.push(asset);
    }
  }

  verifyChecksumManifestEntries(
    oldSumsText,
    priorAssets.map((asset) => asset.name),
  );
  for (const asset of priorAssets) {
    if (oldManifest.get(asset.name) !== asset.sha256) {
      throw new Error(`SHA256SUMS hash mismatch for ${asset.name}`);
    }
  }

  return { priorAssets, retainedAdditions, oldSumsText };
}

export async function verifyAssetMerge(existingDir, additionsDir, downloadedDir) {
  const additions = await describeAssets(additionsDir);
  const { priorAssets, oldSumsText } = await inspectExistingDraftState(existingDir, additions);
  const expected = [...priorAssets, ...additions].sort(byName);
  const downloaded = await describeAssets(downloadedDir);
  if (JSON.stringify(expected) !== JSON.stringify(downloaded))
    throw new Error("Release bytes changed while appending assets");
  if (
    !Buffer.from(oldSumsText, "utf8").equals(readFileSync(path.join(downloadedDir, "SHA256SUMS")))
  ) {
    throw new Error("Previous SHA256SUMS changed while appending assets");
  }
}

function assertPreservedAssets(requiredAssets, downloadedAssets) {
  const downloadedByName = new Map(downloadedAssets.map((asset) => [asset.name, asset]));
  for (const required of requiredAssets) {
    const actual = downloadedByName.get(required.name);
    if (!actual || actual.size !== required.size || actual.sha256 !== required.sha256) {
      throw new Error(
        `Release asset bytes changed during checksum conflict retry: ${required.name}`,
      );
    }
  }
}

function byName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// Append-only for packages. The old checksum remains the authority until every
// old byte AND every staged new byte has survived the round trip unchanged.
// Interrupted attempts that uploaded a subset of our own staged files before
// refreshing SHA256SUMS resume safely after bit-for-bit verification.
// After uploading the merged SHA256SUMS, re-pull remote metadata and SHA256SUMS
// to verify entry-set and byte equality, retrying bounded times only if another
// writer appended disjoint assets concurrently while preserving every existing
// and newly uploaded byte intact.
export async function appendGithubReleaseAssets({
  assetsDir,
  releaseTag,
  repository,
  api = githubApi,
  execute = run,
  maxChecksumRetries = DEFAULT_MAX_CHECKSUM_RETRIES,
}) {
  repository = releaseRepository(repository);
  validateReleaseTag(releaseTag);
  if (!Number.isInteger(maxChecksumRetries) || maxChecksumRetries < 1 || maxChecksumRetries > 10) {
    throw new Error("maxChecksumRetries must be an integer between 1 and 10");
  }
  if (existsSync(path.join(assetsDir, "SHA256SUMS")))
    throw new Error("staged additions must not supply SHA256SUMS");
  const additions = await describeAssets(assetsDir);
  const { release: initial, endpoint } = resolveDraftRelease(repository, releaseTag, api);
  const snapshot = releaseSnapshot(initial);
  const root = mkdtempSync(path.join(tmpdir(), "imgconvert-release-append-"));
  const existing = path.join(root, "existing");
  const merged = path.join(root, "merged");
  mkdirSync(existing);
  mkdirSync(merged);
  try {
    execute("gh", ["release", "download", releaseTag, "--repo", repository, "--dir", existing]);
    const { priorAssets, retainedAdditions } = await inspectExistingDraftState(existing, additions);
    verifyUnchangedRelease(snapshot, api(endpoint));

    const retainedNames = new Set(retainedAdditions.map((asset) => asset.name));
    const missingAdditions = additions.filter((asset) => !retainedNames.has(asset.name));
    if (missingAdditions.length > 0) {
      execute("gh", [
        "release",
        "upload",
        releaseTag,
        ...missingAdditions.map(({ name }) => path.join(assetsDir, name)),
        "--repo",
        repository,
      ]);
    }

    const afterUpload = api(endpoint);
    verifyUnchangedRelease(snapshot, afterUpload, { allowAdded: true });
    execute("gh", ["release", "download", releaseTag, "--repo", repository, "--dir", merged]);
    await verifyAssetMerge(existing, assetsDir, merged);
    if (afterUpload.assets.length !== readdirSync(merged).length)
      throw new Error("Remote release asset set changed during append");

    const requiredAssets = [...priorAssets, ...additions].sort(byName);
    let workingDir = merged;
    let workingRelease = afterUpload;
    let workingSnapshot = releaseSnapshot(workingRelease);

    for (let attempt = 1; attempt <= maxChecksumRetries; attempt++) {
      if (attempt > 1) {
        workingDir = path.join(root, `retry-merged-${attempt}`);
        mkdirSync(workingDir);
        workingRelease = api(endpoint);
        // Never allow modifications/deletions of previously verified assets.
        verifyUnchangedRelease(workingSnapshot, workingRelease, {
          allowAdded: true,
          ignoreChecksum: true,
        });
        workingSnapshot = releaseSnapshot(workingRelease);
        execute("gh", [
          "release",
          "download",
          releaseTag,
          "--repo",
          repository,
          "--dir",
          workingDir,
        ]);
        const downloaded = await describeAssets(workingDir);
        assertPreservedAssets(requiredAssets, downloaded);
        const remoteNonChecksum = workingRelease.assets
          .map((asset) => asset.name)
          .filter((name) => name !== "SHA256SUMS")
          .sort();
        if (
          JSON.stringify(downloaded.map((asset) => asset.name).sort()) !==
          JSON.stringify(remoteNonChecksum)
        ) {
          if (attempt < maxChecksumRetries) continue;
          throw new Error("Remote release asset set kept changing during checksum refresh");
        }
      }

      const refreshed = await refreshGithubReleaseChecksums(workingDir);
      await verifyGithubReleaseChecksums(workingDir, { expectedAssets: refreshed.files });
      const localChecksums = readFileSync(path.join(workingDir, "SHA256SUMS"), "utf8");

      const beforeChecksumUpload = api(endpoint);
      verifyUnchangedRelease(workingSnapshot, beforeChecksumUpload, {
        allowAdded: true,
        ignoreChecksum: true,
      });
      const beforeNames = beforeChecksumUpload.assets
        .map((asset) => asset.name)
        .filter((name) => name !== "SHA256SUMS")
        .sort();
      if (JSON.stringify(beforeNames) !== JSON.stringify([...refreshed.files].sort())) {
        if (attempt < maxChecksumRetries) continue;
        throw new Error(
          `Release asset set changed before SHA256SUMS upload after ${maxChecksumRetries} attempt(s)`,
        );
      }

      execute("gh", [
        "release",
        "upload",
        releaseTag,
        path.join(workingDir, "SHA256SUMS"),
        "--clobber",
        "--repo",
        repository,
      ]);

      // Post-upload re-pull comparison: verify remote metadata AND re-downloaded
      // SHA256SUMS cover the exact remote asset entry set and match uploaded bytes.
      const afterChecksumUpload = api(endpoint);
      verifyUnchangedRelease(workingSnapshot, afterChecksumUpload, {
        allowAdded: true,
        ignoreChecksum: true,
      });
      const remoteAssetNames = afterChecksumUpload.assets
        .map((asset) => asset.name)
        .filter((name) => name !== "SHA256SUMS")
        .sort();

      const verifyDir = path.join(root, `verify-checksum-${attempt}`);
      mkdirSync(verifyDir);
      execute("gh", [
        "release",
        "download",
        releaseTag,
        "--repo",
        repository,
        "--pattern",
        "SHA256SUMS",
        "--dir",
        verifyDir,
      ]);
      const verifyChecksumPath = path.join(verifyDir, "SHA256SUMS");
      const remoteChecksumAssets = afterChecksumUpload.assets.filter(
        (asset) => asset.name === "SHA256SUMS",
      );
      const localChecksumBytes = Buffer.from(localChecksums, "utf8");
      const localChecksumDigest = `sha256:${createHash("sha256").update(localChecksumBytes).digest("hex")}`;
      const remoteMetadataMatches =
        remoteChecksumAssets.length === 1 &&
        remoteChecksumAssets[0].size === localChecksumBytes.length &&
        (remoteChecksumAssets[0].digest == null ||
          remoteChecksumAssets[0].digest === localChecksumDigest);
      const verifyStat = existsSync(verifyChecksumPath) ? lstatSync(verifyChecksumPath) : null;
      const remoteChecksums =
        verifyStat && verifyStat.isFile() && !verifyStat.isSymbolicLink()
          ? readFileSync(verifyChecksumPath, "utf8")
          : null;
      const entrySetMatches =
        JSON.stringify(remoteAssetNames) === JSON.stringify([...refreshed.files].sort());
      const checksumBytesMatch = remoteChecksums !== null && remoteChecksums === localChecksums;

      if (entrySetMatches && checksumBytesMatch && remoteMetadataMatches) {
        verifyChecksumManifestEntries(remoteChecksums, remoteAssetNames);
        console.log(
          `Verified and appended ${additions.length} release assets (uploaded ${missingAdditions.length}, resumed ${retainedAdditions.length}, checksum attempt ${attempt}/${maxChecksumRetries}); Release remains draft`,
        );
        return {
          attempts: attempt,
          files: remoteAssetNames,
          resumed: retainedAdditions.map((asset) => asset.name).sort(),
        };
      }

      if (attempt < maxChecksumRetries) {
        continue;
      }
      throw new Error(
        `SHA256SUMS post-upload re-pull mismatch after ${maxChecksumRetries} attempt(s)`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArguments(process.argv.slice(2), ["assets-dir", "release-tag"]);
    await appendGithubReleaseAssets({
      assetsDir: args["assets-dir"],
      releaseTag: args["release-tag"],
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
