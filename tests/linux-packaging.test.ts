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
  APPIMAGE_BUNDLED_XKB_LIBRARIES,
  APPIMAGE_RUNTIME_ARTIFACTS,
  APPIMAGE_RUNTIME_VERSION,
  CARGO_DEB_VERSION,
  CARGO_GENERATE_RPM_VERSION,
  MINISIGN_ARCHIVE,
  MINISIGN_BINARY_SHA256,
  MINISIGN_VERSION,
  ensureMinisign,
  expectedAurPkgver,
  expectedDebVersion,
  expectedRpmVersion,
  findForbiddenElfRunpaths,
  isForbiddenAppImageLibrary,
  linuxArchDescriptor,
  linuxBundleArtifactNames,
  parseLddOutput,
  verifyFileSha256,
} = toolsModule;

// @ts-expect-error -- Production AppImage packager helpers are plain ESM.
const packagerModule = await import("../scripts/package-linux-gpui.mjs");
const { APP_RUN_SCRIPT, resolveBundledAppImageLibraries } = packagerModule;

// @ts-expect-error -- Production AppImage scrub helper is plain ESM.
const scrubModule = await import("../scripts/scrub-linux-appimage.mjs");
const { scrubAppDirLibraries } = scrubModule;

// @ts-expect-error -- Production Linux install smoke helpers are plain ESM.
const smokeModule = await import("../scripts/smoke-linux-package-install.mjs");
const { appImageBundledXkbSmokeCommand, conversionSmokeCommand, dockerSmokeScript, launchCommand } =
  smokeModule;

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
  it("pins packager, AppImage runtime, and Minisign binary SHA-256 digests for x86_64 and aarch64", () => {
    expect(CARGO_DEB_VERSION).toBe("3.8.0");
    expect(CARGO_GENERATE_RPM_VERSION).toBe("0.21.1");
    expect(APPIMAGETOOL_VERSION).toBe("1.9.1");
    expect(APPIMAGE_RUNTIME_VERSION).toBe("20251108");
    expect(MINISIGN_VERSION).toBe("0.12");
    for (const arch of ["x86_64", "aarch64"]) {
      expect(APPIMAGETOOL_ARTIFACTS[arch].url).toContain(`/download/${APPIMAGETOOL_VERSION}/`);
      expect(APPIMAGETOOL_ARTIFACTS[arch].sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(APPIMAGE_RUNTIME_ARTIFACTS[arch].url).toContain(
        `/download/${APPIMAGE_RUNTIME_VERSION}/runtime-${arch}`,
      );
      expect(APPIMAGE_RUNTIME_ARTIFACTS[arch].sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(MINISIGN_BINARY_SHA256[arch]).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(MINISIGN_ARCHIVE.url).toContain(`/download/${MINISIGN_VERSION}/`);
    expect(MINISIGN_ARCHIVE.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("normalizes prerelease versions for Debian, RPM, and Arch AUR upgrade ordering", () => {
    expect(expectedDebVersion("0.4.0-alpha.1")).toBe("0.4.0~alpha.1");
    expect(expectedDebVersion("0.4.0")).toBe("0.4.0");
    expect(expectedDebVersion("0.4.0-rc.1+build.2")).toBe("0.4.0~rc.1");
    expect(expectedRpmVersion("0.4.0-alpha.1")).toBe("0.4.0~alpha.1");
    expect(expectedAurPkgver("0.4.0-alpha.1")).toBe("0.4.0alpha.1");
    expect(expectedAurPkgver("0.4.0-beta.2+meta")).toBe("0.4.0beta.2");
    expect(expectedAurPkgver("0.4.0-1")).toBe("0.4.0pre.1");
    expect(expectedAurPkgver("0.4.0")).toBe("0.4.0");
    expect(expectedAurPkgver("0.4.0-alpha.1")).not.toContain("-");
  });

  it("maps x64, arm64, and generated amd64/aarch64 AppImage filenames cleanly", () => {
    expect(linuxArchDescriptor("x86_64")).toMatchObject({
      debArch: "amd64",
      rpmArch: "x86_64",
      appImageArch: "amd64",
      updaterTarget: "linux-x86_64",
    });
    expect(linuxArchDescriptor("ImgConvert_0.4.0-alpha.1_amd64.AppImage")).toMatchObject({
      debArch: "amd64",
      appImageToolArch: "x86_64",
    });
    expect(linuxArchDescriptor("ImgConvert_0.4.0-alpha.1_aarch64.AppImage")).toMatchObject({
      debArch: "arm64",
      appImageToolArch: "aarch64",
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
      ...APPIMAGE_BUNDLED_XKB_LIBRARIES,
      "libsafe-bundled-codec.so.1",
    ]) {
      writeFileSync(path.join(libDir, file), "stub");
    }

    expect(isForbiddenAppImageLibrary("libvulkan.so.1")).toBe(true);
    expect(isForbiddenAppImageLibrary("libsafe-bundled-codec.so.1")).toBe(false);
    for (const xkbLib of APPIMAGE_BUNDLED_XKB_LIBRARIES) {
      expect(isForbiddenAppImageLibrary(xkbLib)).toBe(false);
    }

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
    for (const xkbLib of APPIMAGE_BUNDLED_XKB_LIBRARIES) {
      expect(existsSync(path.join(libDir, xkbLib))).toBe(true);
    }
  });

  it("bundles closed XKB runtime libs in AppImage AppRun and verifies clean-host AppImage Docker smoke", () => {
    expect(APP_RUN_SCRIPT).toContain(
      'export LD_LIBRARY_PATH="$HERE/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
    );
    expect(APP_RUN_SCRIPT).not.toContain('LD_LIBRARY_PATH="$HERE/usr/lib:$LD_LIBRARY_PATH"');

    const parsed = parseLddOutput(
      [
        "\tlinux-vdso.so.1 (0x00007fff)",
        "\tlibxkbcommon-x11.so.0 => /lib/x86_64-linux-gnu/libxkbcommon-x11.so.0 (0x00007f01)",
        "\tlibmissing.so.1 => not found",
      ].join("\n"),
    );
    expect(parsed.get("libxkbcommon-x11.so.0")).toBe("/lib/x86_64-linux-gnu/libxkbcommon-x11.so.0");
    expect(parsed.has("libmissing.so.1")).toBe(false);

    const mockLdd: Record<string, string> = {
      "/fake/imgconvert":
        "\tlibxkbcommon-x11.so.0 => /lib/libxkbcommon-x11.so.0 (0x1)\n\tlibxkbcommon.so.0 => /lib/libxkbcommon.so.0 (0x2)\n",
      "/real/libxkbcommon-x11.so.0.0.0": "\tlibxcb-xkb.so.1 => /lib/libxcb-xkb.so.1 (0x3)\n",
      "/real/libxkbcommon.so.0.0.0": "\tlibc.so.6 => /lib/libc.so.6 (0x4)\n",
      "/real/libxcb-xkb.so.1.0.0": "\tlibxcb.so.1 => /lib/libxcb.so.1 (0x5)\n",
    };
    const resolved = resolveBundledAppImageLibraries(
      "/fake/imgconvert",
      APPIMAGE_BUNDLED_XKB_LIBRARIES,
      {
        runLdd: (target: string) => mockLdd[target] ?? "",
        resolveRealPath: (p: string) => p.replace("/lib/", "/real/") + ".0.0",
      },
    );
    expect(resolved).toEqual([
      { soname: "libxkbcommon-x11.so.0", sourcePath: "/real/libxkbcommon-x11.so.0.0.0" },
      { soname: "libxcb-xkb.so.1", sourcePath: "/real/libxcb-xkb.so.1.0.0" },
      { soname: "libxkbcommon.so.0", sourcePath: "/real/libxkbcommon.so.0.0.0" },
    ]);

    expect(() =>
      resolveBundledAppImageLibraries("/fake/imgconvert", ["libvulkan.so.1"], {
        runLdd: () => "",
      }),
    ).toThrow(/forbidden host library/);
    expect(() =>
      resolveBundledAppImageLibraries("/fake/imgconvert", APPIMAGE_BUNDLED_XKB_LIBRARIES, {
        runLdd: () => "\tlibc.so.6 => /lib/libc.so.6 (0x1)\n",
      }),
    ).toThrow(/could not resolve required AppImage XKB runtime/);

    const dockerScript = dockerSmokeScript("/tmp/imgconvert-package.AppImage", {
      bundle: "appimage",
      timeoutSeconds: 15,
      convertSmoke: true,
    });
    expect(dockerScript).not.toMatch(/apt-get[^;]*libxkbcommon-x11-0/);
    expect(dockerScript).not.toMatch(/apt-get[^;]*libxkbcommon0/);
    expect(dockerScript).toContain("dpkg -s libxkbcommon-x11-0");
    expect(dockerScript).toContain("LD_DEBUG=libs");
    const xkbCmd = appImageBundledXkbSmokeCommand("/tmp/imgconvert-package-run.AppImage");
    expect(xkbCmd).toContain("calling init: /tmp/[^[:space:]]+/usr/lib/${lib}");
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

  it("rejects tampered IMGCONVERT_MINISIGN_BIN overrides before signing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "imgconvert-minisign-tamper-"));
    tempDirs.push(dir);
    const fakeMinisign = path.join(dir, "minisign");
    writeFileSync(fakeMinisign, "#!/bin/sh\necho tampered\n", { mode: 0o755 });
    const previous = process.env.IMGCONVERT_MINISIGN_BIN;
    process.env.IMGCONVERT_MINISIGN_BIN = fakeMinisign;
    try {
      await expect(ensureMinisign("x86_64")).rejects.toThrow(/SHA-256 mismatch/);
    } finally {
      if (previous === undefined) {
        delete process.env.IMGCONVERT_MINISIGN_BIN;
      } else {
        process.env.IMGCONVERT_MINISIGN_BIN = previous;
      }
    }
  });

  it("omits desktop MIME associations and %F until GPUI supports CLI file arguments", () => {
    const desktop = readFileSync("packaging/linux/ImgConvert.desktop", "utf8");
    expect(desktop).toContain("Exec=imgconvert\n");
    expect(desktop).not.toContain("%F");
    expect(desktop).not.toContain("MimeType=");
  });

  it.skipIf(process.platform !== "linux")(
    "runs conversion smoke after launch smoke in compound scripts and preserves host conversion failures",
    () => {
      const root = mkdtempSync(path.join(tmpdir(), "imgconvert-smoke-shell-"));
      tempDirs.push(root);
      const markerFile = path.join(root, "convert-ran.txt");
      const fakeBin = path.join(root, "imgconvert-fake");
      writeFileSync(
        fakeBin,
        `#!/bin/sh
if [ "\${IMGCONVERT_PACKAGE_CONVERT_SMOKE:-}" = "1" ]; then
  echo "ran" > "${markerFile}"
  if [ "\${FAKE_CONVERT_FAIL:-0}" = "1" ]; then
    exit 70
  fi
  for ext in jpg webp png avif; do echo ok > "$IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR/smoke.$ext"; done
  echo "imgconvert package conversion smoke passed: jpeg,webp,png,avif"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );
      const fakeXvfbRun = path.join(root, "xvfb-run");
      writeFileSync(fakeXvfbRun, '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
      const fakeXauth = path.join(root, "xauth");
      writeFileSync(fakeXauth, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const launch = launchCommand(fakeBin, { bundle: "deb", timeoutSeconds: 5 });
      const convert = conversionSmokeCommand(fakeBin, { bundle: "deb", timeoutSeconds: 5 });
      const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };

      // Compound launch + convert must NOT short-circuit after launch exits 0.
      const compoundPass = spawnSync("sh", ["-lc", `set -e; ${launch}; ${convert}`], {
        encoding: "utf8",
        env,
      });
      expect(compoundPass.status, compoundPass.stderr).toBe(0);
      expect(existsSync(markerFile)).toBe(true);

      // Failing host conversion must return non-zero (cleanup trap must not mask exit code).
      const hostFail = spawnSync("sh", ["-lc", convert], {
        encoding: "utf8",
        env: { ...env, FAKE_CONVERT_FAIL: "1" },
      });
      expect(hostFail.status).not.toBe(0);
    },
  );

  it
    .skipIf(process.platform !== "linux")
    .each([
      "success",
      "error",
      "timeout",
      "no-marker",
      "no-output",
      "bad-vulkan-probe",
      "unavailable-positive-probe",
      "bad-negative-probe",
      "missing-gpu-interface",
    ])("Snap finite conversion and Vulkan probe smoke handles %s", (mode) => {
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
if [ "$1" = connections ]; then
  if [ "$REVIEW_MODE" = "missing-gpu-interface" ]; then
    echo "content  imgconvert:home  :home  -"
  else
    echo "content[gpu-2404]  imgconvert:gpu-2404  mesa-2404:gpu-2404  -"
  fi
  exit 0
fi
if [ "$1" != run ]; then exit 0; fi
if [ "\${IMGCONVERT_VULKAN_PROBE_ONLY:-}" = "1" ]; then
  if [ "\${VK_DRIVER_FILES:-}" = "/nonexistent-vulkan-icd.json" ]; then
    if [ "$REVIEW_MODE" = "bad-negative-probe" ]; then
      echo "imgconvert vulkan probe: software adapters=llvmpipe"
      exit 0
    fi
    echo "imgconvert vulkan probe: unavailable reason=no driver"
    exit 71
  fi
  if [ "$REVIEW_MODE" = "bad-vulkan-probe" ]; then
    echo "segfaulted"
    exit 139
  fi
  if [ "$REVIEW_MODE" = "unavailable-positive-probe" ]; then
    echo "imgconvert vulkan probe: unavailable reason=no driver"
    exit 71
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
  });

  it("rejects non-$ORIGIN RPATH/RUNPATH entries in readelf -d output", () => {
    expect(
      findForbiddenElfRunpaths(`
  0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]
  0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN/../lib:\${ORIGIN}/lib]
`),
    ).toEqual([]);

    expect(
      findForbiddenElfRunpaths(`
  0x000000000000000f (RPATH)              Library rpath: [/home/runner/work/ImgConvert/target/release/deps:$ORIGIN]
  0x000000000000001d (RUNPATH)            Library runpath: [/usr/local/lib:/home/runner/work/ImgConvert/target/release/deps]
`),
    ).toEqual(["/home/runner/work/ImgConvert/target/release/deps", "/usr/local/lib"]);
  });
});
