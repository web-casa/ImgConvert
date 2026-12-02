// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- Production release tools are plain ESM.
const toolModule1 = await import("../scripts/append-github-release-assets.mjs");
const { appendGithubReleaseAssets } = toolModule1;
// @ts-expect-error -- Production release tools are plain ESM.
const toolModule2 = await import("../scripts/refresh-github-release-checksums.mjs");
const { refreshGithubReleaseChecksums, verifyGithubReleaseChecksums } = toolModule2;
// @ts-expect-error -- Production release tools are plain ESM.
const toolModule3 = await import("../scripts/github-release-client.mjs");
const { releaseSnapshot, resolveDraftRelease, verifyUnchangedRelease, verifyRemoteTag } =
  toolModule3;

function buildStableReleaseApi(remoteDir: string, releaseId = 42) {
  const buildRelease = () => ({
    id: releaseId,
    tag_name: "v1.2.3",
    draft: true,
    body: "release notes",
    assets: readdirSync(remoteDir).map((name) => {
      const bytes = readFileSync(path.join(remoteDir, name));
      return {
        id: name,
        name,
        size: bytes.length,
        updated_at: "2026-09-05",
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      };
    }),
  });
  return (endpoint: string) => {
    if (endpoint.includes("/releases/tags/")) {
      throw new Error(`draft lookup must never use /releases/tags/: ${endpoint}`);
    }
    if (endpoint.includes("/releases?per_page=100&page=")) {
      return endpoint.endsWith("page=1") ? [buildRelease()] : [];
    }
    if (endpoint.endsWith(`/releases/${releaseId}`)) {
      return buildRelease();
    }
    throw new Error(`unexpected API endpoint: ${endpoint}`);
  };
}

function downloadFromRemote(remoteDir: string, args: string[]) {
  const target = args[args.indexOf("--dir") + 1];
  const patternIndex = args.indexOf("--pattern");
  const pattern = patternIndex >= 0 ? args[patternIndex + 1] : null;
  for (const name of readdirSync(remoteDir)) {
    if (pattern && name !== pattern) continue;
    copyFileSync(path.join(remoteDir, name), path.join(target, name));
  }
}

describe("append-only release checksum continuity", () => {
  it("resolves drafts by numeric release ID and rejects missing, published, or duplicate drafts", () => {
    const repository = "web-casa/ImgConvert";
    const draft = { id: 99, tag_name: "v1.2.3", draft: true, body: "", assets: [] };
    expect(resolveDraftRelease(repository, "v1.2.3", () => [draft])).toEqual({
      release: draft,
      endpoint: "repos/web-casa/ImgConvert/releases/99",
    });
    expect(() => resolveDraftRelease(repository, "v1.2.3", () => [])).toThrow(
      /Draft release not found/,
    );
    expect(() =>
      resolveDraftRelease(repository, "v1.2.3", () => [{ ...draft, draft: false }]),
    ).toThrow(/remain a draft/);
    expect(() =>
      resolveDraftRelease(repository, "v1.2.3", () => [draft, { ...draft, id: 100 }]),
    ).toThrow(/Multiple releases found/);
  });

  it("falls back to GraphQL when REST releases list omits a bot-created draft", () => {
    const repository = "web-casa/ImgConvert";
    const botDraft = { id: 466651273, tag_name: "v0.5.0", draft: true, body: "", assets: [] };
    const api = (endpoint: string) => {
      if (endpoint.includes("/releases?per_page=100&page=")) return [];
      if (endpoint === "repos/web-casa/ImgConvert/releases/466651273") return botDraft;
      throw new Error(`unexpected endpoint: ${endpoint}`);
    };
    const graphql = (_query: string, variables: Record<string, unknown>) => {
      expect(variables).toEqual({ owner: "web-casa", name: "ImgConvert", cursor: null });
      return {
        data: {
          repository: {
            releases: {
              nodes: [{ databaseId: 466651273, tagName: "v0.5.0", isDraft: true }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    };
    expect(resolveDraftRelease(repository, "v0.5.0", api, graphql)).toEqual({
      release: botDraft,
      endpoint: "repos/web-casa/ImgConvert/releases/466651273",
    });

    const duplicateGraphql = () => ({
      data: {
        repository: {
          releases: {
            nodes: [
              { databaseId: 466651273, tagName: "v0.5.0", isDraft: true },
              { databaseId: 466651274, tagName: "v0.5.0", isDraft: true },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    });
    expect(() =>
      resolveDraftRelease(
        repository,
        "v0.5.0",
        (endpoint: string) => {
          if (endpoint.includes("/releases?per_page=100&page=")) return [];
          const id = Number(endpoint.split("/").pop());
          return { ...botDraft, id };
        },
        duplicateGraphql,
      ),
    ).toThrow(/Multiple releases found/);
  });

  it("resolves annotated remote tags and rejects a moved tag before publication", () => {
    const repository = "web-casa/ImgConvert";
    const sourceSha = "a".repeat(40);
    const tagSha = "b".repeat(40);
    const api = (endpoint: string) =>
      endpoint.includes("/git/ref/")
        ? { ref: "refs/tags/v1.2.3", object: { type: "tag", sha: tagSha } }
        : { object: { type: "commit", sha: sourceSha } };
    expect(() => verifyRemoteTag(repository, "v1.2.3", sourceSha, api)).not.toThrow();
    expect(() => verifyRemoteTag(repository, "v1.2.3", "c".repeat(40), api)).toThrow(/tag changed/);
  });

  it.each([
    "valid",
    "corrupt-before",
    "old-replaced",
    "new-replaced",
    "unexpected-added",
    "old-sums-replaced",
  ])("handles %s across real checksum and merge code", async (mode) => {
    const root = mkdtempSync(path.join(tmpdir(), "imgconvert-append-test-"));
    try {
      const remote = path.join(root, "remote");
      const staged = path.join(root, "staged");
      mkdirSync(remote);
      mkdirSync(staged);
      writeFileSync(path.join(remote, "old.dmg"), "previously verified DMG");
      await refreshGithubReleaseChecksums(remote);
      writeFileSync(path.join(staged, "new.zip"), "new verified ZIP");
      if (mode === "corrupt-before") writeFileSync(path.join(remote, "old.dmg"), "corrupted");
      const uploads: string[][] = [];
      const stableApi = buildStableReleaseApi(remote);
      const execute = (command: string, args: string[]) => {
        expect(command).toBe("gh");
        if (args[1] === "download") {
          downloadFromRemote(remote, args);
        } else if (args[1] === "upload") {
          uploads.push(args);
          for (const file of args
            .slice(3, args.indexOf("--repo"))
            .filter((arg) => arg !== "--clobber"))
            copyFileSync(file, path.join(remote, path.basename(file)));
          if (!args.includes("--clobber")) {
            if (mode === "old-replaced") writeFileSync(path.join(remote, "old.dmg"), "replacement");
            if (mode === "new-replaced") writeFileSync(path.join(remote, "new.zip"), "replacement");
            if (mode === "unexpected-added")
              writeFileSync(path.join(remote, "extra.deb"), "unexpected");
            if (mode === "old-sums-replaced")
              writeFileSync(path.join(remote, "SHA256SUMS"), "replacement\n");
          }
        } else throw new Error("unexpected command");
        return "";
      };
      const operation = appendGithubReleaseAssets({
        assetsDir: staged,
        releaseTag: "v1.2.3",
        repository: "web-casa/ImgConvert",
        api: stableApi,
        execute,
      });
      if (mode === "valid") {
        await expect(operation).resolves.toMatchObject({
          attempts: 1,
          files: ["new.zip", "old.dmg"],
          resumed: [],
        });
        await expect(verifyGithubReleaseChecksums(remote)).resolves.toMatchObject({
          files: ["new.zip", "old.dmg"],
        });
        expect(uploads).toHaveLength(2);
      } else {
        await expect(operation).rejects.toThrow();
        expect(uploads.some((args) => args.includes("--clobber"))).toBe(false);
        if (mode === "corrupt-before") expect(uploads).toHaveLength(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resumes an interrupted partial append after verifying prior and retained bytes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "imgconvert-append-resume-"));
    try {
      const remote = path.join(root, "remote");
      const staged = path.join(root, "staged");
      mkdirSync(remote);
      mkdirSync(staged);
      writeFileSync(path.join(remote, "old.dmg"), "previously verified DMG");
      await refreshGithubReleaseChecksums(remote);

      // Simulate an interrupted prior attempt that uploaded part1.deb before SHA256SUMS refreshed.
      writeFileSync(path.join(staged, "part1.deb"), "verified part 1");
      writeFileSync(path.join(staged, "part2.rpm"), "verified part 2");
      writeFileSync(path.join(remote, "part1.deb"), "verified part 1");

      const uploads: string[][] = [];
      const stableApi = buildStableReleaseApi(remote);
      const execute = (command: string, args: string[]) => {
        expect(command).toBe("gh");
        if (args[1] === "download") {
          downloadFromRemote(remote, args);
        } else if (args[1] === "upload") {
          uploads.push(args);
          for (const file of args
            .slice(3, args.indexOf("--repo"))
            .filter((arg) => arg !== "--clobber"))
            copyFileSync(file, path.join(remote, path.basename(file)));
        } else throw new Error("unexpected command");
        return "";
      };

      const result = await appendGithubReleaseAssets({
        assetsDir: staged,
        releaseTag: "v1.2.3",
        repository: "web-casa/ImgConvert",
        api: stableApi,
        execute,
      });

      expect(result).toEqual({
        attempts: 1,
        files: ["old.dmg", "part1.deb", "part2.rpm"],
        resumed: ["part1.deb"],
      });
      // First upload only uploads missing part2.rpm; second upload refreshes SHA256SUMS.
      expect(uploads).toHaveLength(2);
      expect(uploads[0].some((arg) => arg.endsWith("part1.deb"))).toBe(false);
      expect(uploads[0].some((arg) => arg.endsWith("part2.rpm"))).toBe(true);
      await expect(verifyGithubReleaseChecksums(remote)).resolves.toMatchObject({
        files: ["old.dmg", "part1.deb", "part2.rpm"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects mismatched retained partial bytes and already-committed asset collisions", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "imgconvert-append-resume-reject-"));
    try {
      const remote = path.join(root, "remote");
      const staged = path.join(root, "staged");
      mkdirSync(remote);
      mkdirSync(staged);
      writeFileSync(path.join(remote, "old.dmg"), "previously verified DMG");
      await refreshGithubReleaseChecksums(remote);

      // Retained partial file has different bytes -> fail closed before uploading.
      writeFileSync(path.join(staged, "part1.deb"), "verified part 1");
      writeFileSync(path.join(remote, "part1.deb"), "corrupted partial bytes");

      let uploadCalls = 0;
      const stableApi = buildStableReleaseApi(remote);
      const execute = (command: string, args: string[]) => {
        expect(command).toBe("gh");
        if (args[1] === "download") {
          downloadFromRemote(remote, args);
        } else if (args[1] === "upload") {
          uploadCalls += 1;
        }
        return "";
      };

      await expect(
        appendGithubReleaseAssets({
          assetsDir: staged,
          releaseTag: "v1.2.3",
          repository: "web-casa/ImgConvert",
          api: stableApi,
          execute,
        }),
      ).rejects.toThrow(/Retained partial release asset bytes mismatch/);
      expect(uploadCalls).toBe(0);

      // Already-committed collision (listed in old SHA256SUMS) -> fail closed.
      rmSync(path.join(remote, "part1.deb"));
      rmSync(path.join(staged, "part1.deb"));
      writeFileSync(path.join(staged, "old.dmg"), "previously verified DMG");
      await expect(
        appendGithubReleaseAssets({
          assetsDir: staged,
          releaseTag: "v1.2.3",
          repository: "web-casa/ImgConvert",
          api: stableApi,
          execute,
        }),
      ).rejects.toThrow(/already committed old\.dmg/);
      expect(uploadCalls).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries bounded times when a concurrent disjoint asset lands during SHA256SUMS upload", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "imgconvert-append-retry-"));
    try {
      const remote = path.join(root, "remote");
      const staged = path.join(root, "staged");
      mkdirSync(remote);
      mkdirSync(staged);
      writeFileSync(path.join(remote, "old.dmg"), "previously verified DMG");
      await refreshGithubReleaseChecksums(remote);
      writeFileSync(path.join(staged, "new.zip"), "new verified ZIP");

      let clobberCount = 0;
      const stableApi = buildStableReleaseApi(remote);
      const execute = (command: string, args: string[]) => {
        expect(command).toBe("gh");
        if (args[1] === "download") {
          downloadFromRemote(remote, args);
        } else if (args[1] === "upload") {
          for (const file of args
            .slice(3, args.indexOf("--repo"))
            .filter((arg) => arg !== "--clobber"))
            copyFileSync(file, path.join(remote, path.basename(file)));
          if (args.includes("--clobber")) {
            clobberCount += 1;
            if (clobberCount === 1) {
              // Simulate another finalizer appending a disjoint asset concurrently.
              writeFileSync(path.join(remote, "concurrent.deb"), "disjoint concurrent DEB");
            }
          }
        } else throw new Error("unexpected command");
        return "";
      };

      const result = await appendGithubReleaseAssets({
        assetsDir: staged,
        releaseTag: "v1.2.3",
        repository: "web-casa/ImgConvert",
        api: stableApi,
        execute,
      });

      expect(result).toEqual({
        attempts: 2,
        files: ["concurrent.deb", "new.zip", "old.dmg"],
        resumed: [],
      });
      expect(clobberCount).toBe(2);
      await expect(verifyGithubReleaseChecksums(remote)).resolves.toMatchObject({
        files: ["concurrent.deb", "new.zip", "old.dmg"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when post-upload SHA256SUMS re-pull keeps mismatching across retries", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "imgconvert-append-exhaust-"));
    try {
      const remote = path.join(root, "remote");
      const staged = path.join(root, "staged");
      mkdirSync(remote);
      mkdirSync(staged);
      writeFileSync(path.join(remote, "old.dmg"), "previously verified DMG");
      await refreshGithubReleaseChecksums(remote);
      writeFileSync(path.join(staged, "new.zip"), "new verified ZIP");

      let clobberCount = 0;
      const stableApi = buildStableReleaseApi(remote);
      const execute = (command: string, args: string[]) => {
        expect(command).toBe("gh");
        if (args[1] === "download") {
          downloadFromRemote(remote, args);
        } else if (args[1] === "upload") {
          for (const file of args
            .slice(3, args.indexOf("--repo"))
            .filter((arg) => arg !== "--clobber"))
            copyFileSync(file, path.join(remote, path.basename(file)));
          if (args.includes("--clobber")) {
            clobberCount += 1;
            // Remote SHA256SUMS is immediately overwritten by another writer on every attempt.
            writeFileSync(path.join(remote, "SHA256SUMS"), `stale-${clobberCount}\n`);
          }
        } else throw new Error("unexpected command");
        return "";
      };

      await expect(
        appendGithubReleaseAssets({
          assetsDir: staged,
          releaseTag: "v1.2.3",
          repository: "web-casa/ImgConvert",
          api: stableApi,
          execute,
          maxChecksumRetries: 2,
        }),
      ).rejects.toThrow(/post-upload re-pull mismatch after 2 attempt/);
      expect(clobberCount).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects tampered existing asset bytes detected during a checksum conflict retry", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "imgconvert-append-tamper-retry-"));
    try {
      const remote = path.join(root, "remote");
      const staged = path.join(root, "staged");
      mkdirSync(remote);
      mkdirSync(staged);
      writeFileSync(path.join(remote, "old.dmg"), "previously verified DMG");
      await refreshGithubReleaseChecksums(remote);
      writeFileSync(path.join(staged, "new.zip"), "new verified ZIP");

      let clobberCount = 0;
      const stableApi = buildStableReleaseApi(remote);
      const execute = (command: string, args: string[]) => {
        expect(command).toBe("gh");
        if (args[1] === "download") {
          downloadFromRemote(remote, args);
        } else if (args[1] === "upload") {
          for (const file of args
            .slice(3, args.indexOf("--repo"))
            .filter((arg) => arg !== "--clobber"))
            copyFileSync(file, path.join(remote, path.basename(file)));
          if (args.includes("--clobber")) {
            clobberCount += 1;
            writeFileSync(path.join(remote, "old.dmg"), "tampered DMG");
          }
        } else throw new Error("unexpected command");
        return "";
      };

      await expect(
        appendGithubReleaseAssets({
          assetsDir: staged,
          releaseTag: "v1.2.3",
          repository: "web-casa/ImgConvert",
          api: stableApi,
          execute,
        }),
      ).rejects.toThrow(/Release asset changed/);
      expect(clobberCount).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects last-minute attachment replacement, note changes and publication", () => {
    const release = {
      id: 1,
      tag_name: "v1.2.3",
      draft: true,
      body: "unsigned SmartScreen",
      assets: [{ id: 2, name: "a.dmg", size: 9, updated_at: "today" }],
    };
    const snapshot = releaseSnapshot(release);
    expect(() => verifyUnchangedRelease(snapshot, { ...release, body: "removed warning" })).toThrow(
      /notes changed/,
    );
    expect(() =>
      verifyUnchangedRelease(snapshot, { ...release, assets: [{ ...release.assets[0], id: 3 }] }),
    ).toThrow(/asset changed/);
    expect(() => verifyUnchangedRelease(snapshot, { ...release, draft: false })).toThrow(
      /remain a draft/,
    );
  });
});
