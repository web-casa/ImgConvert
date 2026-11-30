// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error -- Production packaging helpers are plain ESM.
const toolsModule = await import("../scripts/linux-packaging-tools.mjs");
const {
  APPIMAGETOOL_ARTIFACTS,
  APPIMAGETOOL_VERSION,
  CARGO_DEB_VERSION,
  CARGO_GENERATE_RPM_VERSION,
  MINISIGN_ARCHIVE,
  MINISIGN_VERSION,
  expectedDebVersion,
  expectedRpmVersion,
  isForbiddenAppImageLibrary,
  linuxArchDescriptor,
  linuxBundleArtifactNames,
  verifyFileSha256,
} = toolsModule;

// @ts-expect-error -- Production AppImage scrub helper is plain ESM.
const scrubModule = await import("../scripts/scrub-linux-appimage.mjs");
const { scrubAppDirLibraries } = scrubModule;

// @ts-expect-error -- Production updater script is plain ESM.
const updaterModule = await import("../scripts/release-linux-updater.mjs");
const {
  buildTrustedComment,
  resolveSigningPrivateKey,
  resolveUpdaterEndpoint,
  resolveUpdaterPubkey,
} = updaterModule;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Linux GPUI packaging contract and tool pinning", () => {
  it("pins packager versions and valid SHA-256 digests for x86_64 and aarch64", () => {
    expect(CARGO_DEB_VERSION).toBe("3.8.0");
    expect(CARGO_GENERATE_RPM_VERSION).toBe("0.21.1");
    expect(APPIMAGETOOL_VERSION).toBe("1.9.1");
    expect(MINISIGN_VERSION).toBe("0.12");
    for (const arch of ["x86_64", "aarch64"]) {
      expect(APPIMAGETOOL_ARTIFACTS[arch].url).toContain(`/download/${APPIMAGETOOL_VERSION}/`);
      expect(APPIMAGETOOL_ARTIFACTS[arch].sha256).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(MINISIGN_ARCHIVE.url).toContain(`/download/${MINISIGN_VERSION}/`);
    expect(MINISIGN_ARCHIVE.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("normalizes prerelease versions for Debian and RPM upgrade ordering", () => {
    expect(expectedDebVersion("0.4.0-alpha.1")).toBe("0.4.0~alpha.1");
    expect(expectedDebVersion("0.4.0")).toBe("0.4.0");
    expect(expectedDebVersion("0.4.0-rc.1+build.2")).toBe("0.4.0~rc.1");
    expect(expectedRpmVersion("0.4.0-alpha.1")).toBe("0.4.0~alpha.1");
  });

  it("maps x64 and arm64 bundle names identically to the GitHub release contract", () => {
    expect(linuxArchDescriptor("x86_64")).toMatchObject({
      debArch: "amd64",
      rpmArch: "x86_64",
      appImageArch: "amd64",
      updaterTarget: "linux-x86_64",
    });
    expect(linuxArchDescriptor("aarch64")).toMatchObject({
      debArch: "arm64",
      rpmArch: "aarch64",
      appImageArch: "aarch64",
      updaterTarget: "linux-aarch64",
    });
    expect(linuxBundleArtifactNames("0.4.0-alpha.1", "x64")).toEqual({
      deb: "ImgConvert_0.4.0-alpha.1_amd64.deb",
      rpm: "ImgConvert-0.4.0-alpha.1-1.x86_64.rpm",
      appimage: "ImgConvert_0.4.0-alpha.1_amd64.AppImage",
    });
    expect(linuxBundleArtifactNames("0.4.0-alpha.1", "arm64")).toEqual({
      deb: "ImgConvert_0.4.0-alpha.1_arm64.deb",
      rpm: "ImgConvert-0.4.0-alpha.1-1.aarch64.rpm",
      appimage: "ImgConvert_0.4.0-alpha.1_aarch64.AppImage",
    });
  });

  it("scrubs forbidden host Vulkan, GL, EGL, Wayland, libc, and libgcrypt libraries from AppDir", () => {
    const appDir = mkdtempSync(path.join(tmpdir(), "imgconvert-appdir-scrub-"));
    tempDirs.push(appDir);
    const libDir = path.join(appDir, "usr", "lib");
    mkdirSync(libDir, { recursive: true });
    for (const file of [
      "libvulkan.so.1",
      "libGL.so.1",
      "libEGL_mesa.so.0",
      "libwayland-client.so.0",
      "libc.so.6",
      "libgcrypt.so.20",
      "libdrm.so.2",
      "libsafe-bundled-codec.so.1",
    ]) {
      writeFileSync(path.join(libDir, file), "stub");
    }

    expect(isForbiddenAppImageLibrary("libvulkan.so.1")).toBe(true);
    expect(isForbiddenAppImageLibrary("libsafe-bundled-codec.so.1")).toBe(false);

    const removed = scrubAppDirLibraries(appDir);
    expect(removed).toEqual([
      "usr/lib/libEGL_mesa.so.0",
      "usr/lib/libGL.so.1",
      "usr/lib/libc.so.6",
      "usr/lib/libdrm.so.2",
      "usr/lib/libgcrypt.so.20",
      "usr/lib/libvulkan.so.1",
      "usr/lib/libwayland-client.so.0",
    ]);
    expect(existsSync(path.join(libDir, "libsafe-bundled-codec.so.1"))).toBe(true);
  });

  it("enforces fail-closed SHA-256 verification and updater signing metadata helpers", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "imgconvert-sha-verify-"));
    tempDirs.push(dir);
    const file = path.join(dir, "tool.bin");
    writeFileSync(file, "payload");
    expect(() => verifyFileSha256(file, "0".repeat(64), "tool")).toThrow(/SHA-256 mismatch/);

    expect(() => resolveUpdaterPubkey({ IMGCONVERT_UPDATER_PUBKEY: "   " })).toThrow(
      /refusing to fall back/,
    );
    expect(resolveUpdaterPubkey({ TAURI_UPDATER_PUBKEY: "pubkey-base64" })).toBe("pubkey-base64");
    expect(
      resolveUpdaterEndpoint({
        IMGCONVERT_UPDATER_ENDPOINT:
          "https://github.com/web-casa/ImgConvert/releases/latest/download/latest-v2.json",
      }),
    ).toBe("https://github.com/web-casa/ImgConvert/releases/latest/download/latest-v2.json");
    expect(() =>
      resolveUpdaterEndpoint({
        IMGCONVERT_UPDATER_ENDPOINT:
          "https://github.com/web-casa/ImgConvert/releases/latest/download/latest.json",
      }),
    ).toThrow(/latest-v2\.json/);
    expect(
      resolveSigningPrivateKey({
        TAURI_SIGNING_PRIVATE_KEY: Buffer.from("untrusted comment: key\nRWtest\n").toString(
          "base64",
        ),
      }),
    ).toBe("untrusted comment: key\nRWtest\n");
    expect(
      buildTrustedComment({
        artifactName: "ImgConvert_0.4.0_amd64.AppImage",
        version: "0.4.0",
        target: "linux-x86_64",
        timestampSeconds: 1700000000,
      }),
    ).toBe(
      "timestamp:1700000000\tfile:ImgConvert_0.4.0_amd64.AppImage\tversion=0.4.0\ttarget=linux-x86_64\tformat=appimage",
    );
  });

  it
    .skipIf(process.platform !== "linux")
    .each(["success", "error", "timeout", "no-marker", "no-output", "bad-vulkan-probe"])(
    "Snap finite conversion and Vulkan probe smoke handles %s",
    (mode) => {
      const root = mkdtempSync(path.join(tmpdir(), "imgconvert-snap-smoke-"));
      tempDirs.push(root);
      const workflow = readFileSync(".github/workflows/snap-store-release.yml", "utf8");
      const stepStart = workflow.indexOf("name: Install and smoke built snap");
      expect(stepStart).toBeGreaterThan(-1);
      const runStart = workflow.indexOf("run: |\n", stepStart);
      const nextStep = workflow.indexOf("\n      - uses:", runStart);
      const script = workflow
        .slice(runStart + "run: |\n".length, nextStep)
        .split("\n")
        .map((line) => line.replace(/^ {10}/u, ""))
        .join("\n");

      for (const [name, body] of Object.entries({
        sudo: 'exec "$@"',
        "xvfb-run": 'shift; exec "$@"',
        snap: `
if [ "$1" != run ]; then exit 0; fi
if [ "\${IMGCONVERT_VULKAN_PROBE_ONLY:-}" = "1" ]; then
  if [ "$REVIEW_MODE" = "bad-vulkan-probe" ]; then
    echo "segfaulted"
    exit 139
  fi
  echo "imgconvert vulkan probe: software adapters=llvmpipe (Vulkan 1.3.0)"
  exit 0
fi
case "$REVIEW_MODE" in
  error) exit 70 ;;
  timeout) sleep 1; exit 0 ;;
esac
for ext in jpg webp png avif; do
  if [ "$REVIEW_MODE" != no-output ]; then echo fixture > "$IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR/smoke.$ext"; fi
done
if [ "$REVIEW_MODE" != no-marker ]; then echo 'imgconvert package conversion smoke passed: jpeg,webp,png,avif'; fi
exit 0`,
      })) {
        writeFileSync(path.join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }

      const result = spawnSync(
        "bash",
        [
          "-c",
          script
            .replace(
              'smoke_dir="$HOME/snap/imgconvert/common/release-smoke"',
              'smoke_dir="$REVIEW_SMOKE_DIR"',
            )
            .replaceAll("timeout 20s", "timeout 0.2s"),
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            IMGCONVERT_SNAP: "fixture.snap",
            REVIEW_MODE: mode,
            REVIEW_SMOKE_DIR: path.join(root, "results"),
          },
          timeout: 5_000,
        },
      );
      expect(result.error).toBeUndefined();
      if (mode === "success") {
        expect(result.status, result.stderr).toBe(0);
      } else {
        expect(result.status).not.toBe(0);
      }
    },
  );
});
