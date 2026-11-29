// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

// @ts-expect-error -- The production CLI intentionally remains a plain ESM script.
const bundleArtifactsModule = await import("../scripts/check-macos-bundle-artifacts.mjs");
const { shortNumericVersion, validateMountedDmgEntries } = bundleArtifactsModule;

describe("mounted DMG root allowlist and version separation", () => {
  it("strips prerelease suffixes for CFBundleShortVersionString while preserving full release version", () => {
    expect(shortNumericVersion("0.4.0-alpha.1")).toBe("0.4.0");
    expect(shortNumericVersion("0.4.0+build.2")).toBe("0.4.0");
    expect(shortNumericVersion("0.4.0")).toBe("0.4.0");
  });
  it("accepts the expected app bundle, Applications symlink, and Finder metadata", () => {
    const errors = validateMountedDmgEntries([
      { name: "ImgConvert.app", isDirectory: true, isSymbolicLink: false, linkTarget: null },
      {
        name: "Applications",
        isDirectory: false,
        isSymbolicLink: true,
        linkTarget: "/Applications",
      },
      { name: ".DS_Store", isDirectory: false, isSymbolicLink: false, linkTarget: null },
      { name: ".fseventsd", isDirectory: true, isSymbolicLink: false, linkTarget: null },
    ]);
    expect(errors).toEqual([]);
  });

  it("rejects unexpected payloads and rogue scripts inside the DMG root", () => {
    const errors = validateMountedDmgEntries([
      { name: "ImgConvert.app", isDirectory: true, isSymbolicLink: false, linkTarget: null },
      {
        name: "Applications",
        isDirectory: false,
        isSymbolicLink: true,
        linkTarget: "/Applications",
      },
      {
        name: "install-helper.command",
        isDirectory: false,
        isSymbolicLink: false,
        linkTarget: null,
      },
      { name: ".hidden-payload", isDirectory: false, isSymbolicLink: false, linkTarget: null },
    ]);
    expect(errors).toEqual([
      "unexpected payload inside mounted DMG root: install-helper.command",
      "unexpected payload inside mounted DMG root: .hidden-payload",
    ]);
  });

  it("rejects missing app bundles or hijacked Applications symlinks", () => {
    const errors = validateMountedDmgEntries([
      { name: "Applications", isDirectory: false, isSymbolicLink: true, linkTarget: "/tmp/evil" },
    ]);
    expect(errors).toEqual([
      "mounted DMG Applications entry must symlink to /Applications (got /tmp/evil)",
      "mounted DMG root must contain exactly one ImgConvert.app (found 0)",
    ]);
  });
});
