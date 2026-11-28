// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

// @ts-expect-error -- The production CLI intentionally remains a plain ESM script.
const submissionModule = await import("../scripts/submit-macos-mas-pkg.mjs");
const { appStoreCredentials, buildAltoolArgs, parseOptions } = submissionModule;

describe("Mac App Store submission CLI", () => {
  it("validates by default and requires an explicit upload flag", () => {
    expect(parseOptions([])).toEqual({ help: false, pkg: null, target: "", upload: false });
    expect(parseOptions(["--pkg=build/ImgConvert.pkg", "--upload"])).toEqual({
      help: false,
      pkg: "build/ImgConvert.pkg",
      target: "",
      upload: true,
    });
    expect(parseOptions(["--target=universal-apple-darwin"])).toMatchObject({
      target: "universal-apple-darwin",
    });
  });

  it("rejects unknown arguments and empty package paths", () => {
    expect(() => parseOptions(["--publish"])).toThrow(/unknown argument/);
    expect(() => parseOptions(["--pkg="])).toThrow(/package path is required/);
    expect(() => parseOptions(["--target=linux-x86_64"])).toThrow(/unsupported macOS target/);
  });

  it("requires both Apple ID credentials and rejects multiline values", () => {
    expect(() => appStoreCredentials({ APPLE_ID: "publisher@example.com" })).toThrow(
      /APPLE_PASSWORD is required/,
    );
    expect(() =>
      appStoreCredentials({
        APPLE_ID: "publisher@example.com\nsecond@example.com",
        APPLE_PASSWORD: "app-password",
      }),
    ).toThrow(/unsupported characters/);
  });

  it("builds documented altool validation arguments without exposing plaintext password in argv", () => {
    const credentials = {
      appleId: "publisher@example.com",
      password: "app-password",
      provider: "EXAMPLE",
    };
    const args = buildAltoolArgs("validate", "/tmp/ImgConvert.pkg", credentials);
    expect(args).toEqual([
      "altool",
      "--validate-app",
      "-f",
      "/tmp/ImgConvert.pkg",
      "-t",
      "macos",
      "-u",
      "publisher@example.com",
      "-p",
      "@env:APPLE_PASSWORD",
      "--output-format",
      "xml",
      "--asc-provider",
      "EXAMPLE",
    ]);
    expect(args.join(" ")).not.toContain("app-password");
  });

  it("builds upload arguments without an optional provider and supports API keys", () => {
    expect(
      buildAltoolArgs("upload", "/tmp/ImgConvert.pkg", {
        appleId: "publisher@example.com",
        password: "app-password",
        provider: null,
      }),
    ).toEqual([
      "altool",
      "--upload-app",
      "-f",
      "/tmp/ImgConvert.pkg",
      "-t",
      "macos",
      "-u",
      "publisher@example.com",
      "-p",
      "@env:APPLE_PASSWORD",
      "--output-format",
      "xml",
    ]);
    expect(
      buildAltoolArgs("upload", "/tmp/ImgConvert.pkg", {
        mode: "api-key",
        apiKey: "KEY1234567",
        apiIssuer: "issuer-uuid",
        provider: null,
      }),
    ).toEqual([
      "altool",
      "--upload-app",
      "-f",
      "/tmp/ImgConvert.pkg",
      "-t",
      "macos",
      "--apiKey",
      "KEY1234567",
      "--apiIssuer",
      "issuer-uuid",
      "--output-format",
      "xml",
    ]);
  });

  it("rejects unsupported App Store operations", () => {
    expect(() =>
      buildAltoolArgs("delete", "/tmp/ImgConvert.pkg", {
        appleId: "publisher@example.com",
        password: "app-password",
        provider: null,
      }),
    ).toThrow(/unsupported App Store operation/);
  });
});
