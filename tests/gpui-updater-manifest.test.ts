// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
// @ts-expect-error -- The production CLI deliberately remains ESM.
import * as updaterManifest from "../scripts/gpui-updater-manifest.mjs";

const { createGpuiManifest, assertLegacyUpdaterVersion } = updaterManifest;

function makeEncodedMinisign({
  version,
  target,
  format,
  prehashed = true,
  sigByte = 0x11,
}: {
  version: string;
  target: string;
  format: string;
  prehashed?: boolean;
  sigByte?: number;
}): string {
  const alg = Buffer.from(prehashed ? "ED" : "Ed", "ascii");
  const keyId = Buffer.from("IMGCTEST", "ascii");
  const sig = Buffer.alloc(64, sigByte);
  const globalSig = Buffer.alloc(64, sigByte ^ 0x55);
  const line1 = "untrusted comment: signature from imgconvert test key";
  const line2 = Buffer.concat([alg, keyId, sig]).toString("base64");
  const line3 = `trusted comment: timestamp:1792315700\tfile:test\tversion=${version}\ttarget=${target}\tformat=${format}`;
  const line4 = globalSig.toString("base64");
  return Buffer.from(`${line1}\n${line2}\n${line3}\n${line4}\n`, "utf8").toString("base64");
}

const fixture = () => ({
  version: "0.4.1",
  minimum_system_version: { linux: "5.4", macos: "12.0", windows: "10.0.18362" },
  platforms: {
    "linux-aarch64": {
      url: "https://github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage",
      signature: makeEncodedMinisign({
        version: "0.4.1",
        target: "linux-aarch64",
        format: "appimage",
      }),
      format: "appimage",
    },
  },
});

describe("separate GPUI updater channel", () => {
  it("keeps the format and compatibility metadata required by both clients", () => {
    const manifest = createGpuiManifest(fixture());
    expect(manifest.platforms["linux-aarch64"].format).toBe("appimage");
    expect(manifest.minimum_system_version.macos).toBe("12.0");
  });

  it("never lets the legacy endpoint advertise the GPUI line", () => {
    expect(() => assertLegacyUpdaterVersion("0.3.2")).not.toThrow();
    expect(() => assertLegacyUpdaterVersion("0.2.99")).toThrow("legacy");
    expect(() => assertLegacyUpdaterVersion("0.4.0")).toThrow("legacy");
    expect(() => assertLegacyUpdaterVersion("1.0.0")).toThrow("legacy");
  });

  it("supplies consistent macOS aliases for old and new SDKs", () => {
    const entry = {
      url: "https://github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.app.tar.gz",
      signature: makeEncodedMinisign({
        version: "0.4.1",
        target: "macos-aarch64",
        format: "app",
      }),
      format: "app",
    };
    const value = { ...fixture(), platforms: { "darwin-aarch64": entry } };
    const result = createGpuiManifest(value);
    expect(result.platforms["macos-aarch64"]).toEqual(result.platforms["darwin-aarch64"]);
    expect(() =>
      createGpuiManifest({
        ...value,
        platforms: {
          ...value.platforms,
          "macos-aarch64": {
            ...entry,
            signature: makeEncodedMinisign({
              version: "0.4.1",
              target: "macos-aarch64",
              format: "app",
              sigByte: 0x22,
            }),
          },
        },
      }),
    ).toThrow("Conflicting");
  });

  it("rejects missing format, non-GitHub hosts, and unsafe URLs", () => {
    const value = fixture();
    value.platforms["linux-aarch64"].format = "";
    expect(() => createGpuiManifest(value)).toThrow("format");
    value.platforms["linux-aarch64"].format = "appimage";
    value.platforms["linux-aarch64"].url =
      "http://github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage";
    expect(() => createGpuiManifest(value)).toThrow("HTTPS");
    value.platforms["linux-aarch64"].url = "https://evil.example/ImgConvert.AppImage";
    expect(() => createGpuiManifest(value)).toThrow("allowed GitHub release host");
    value.platforms["linux-aarch64"].url =
      "https://github.com:8443/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage";
    expect(() => createGpuiManifest(value)).toThrow("allowed GitHub release host");
  });

  it("rejects legacy non-prehashed signatures and mismatched trusted_comment metadata", () => {
    const value = fixture();
    value.platforms["linux-aarch64"].signature = makeEncodedMinisign({
      version: "0.4.1",
      target: "linux-aarch64",
      format: "appimage",
      prehashed: false,
    });
    expect(() => createGpuiManifest(value)).toThrow("prehashed");

    value.platforms["linux-aarch64"].signature = makeEncodedMinisign({
      version: "0.4.0",
      target: "linux-aarch64",
      format: "appimage",
    });
    expect(() => createGpuiManifest(value)).toThrow("version");

    value.platforms["linux-aarch64"].signature = makeEncodedMinisign({
      version: "0.4.1",
      target: "linux-x86_64",
      format: "appimage",
    });
    expect(() => createGpuiManifest(value)).toThrow("target");

    value.platforms["linux-aarch64"].signature = makeEncodedMinisign({
      version: "0.4.1",
      target: "linux-aarch64",
      format: "deb",
    });
    expect(() => createGpuiManifest(value)).toThrow("format");
  });

  it("fails closed for malformed SemVer and absent or weakened system requirements", () => {
    for (const badVersion of ["0.4.1-+", "0.4.1-..", "0.4.1-01", "0.4.1+"]) {
      expect(() => createGpuiManifest({ ...fixture(), version: badVersion })).toThrow("SemVer");
    }
    const value = fixture();
    value.minimum_system_version.macos = "11.0";
    expect(() => createGpuiManifest(value)).toThrow("baseline");
    value.minimum_system_version.macos = "12.0";
    value.minimum_system_version.linux = "unknown";
    expect(() => createGpuiManifest(value)).toThrow("numeric");
  });
});
