// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error -- The production CLI intentionally remains a plain ESM script.
const submissionModule = await import("../scripts/submit-macos-mas-pkg.mjs");
const { appStoreCredentials, buildAltoolArgs, findMasPkg, parseOptions, prepareAltoolAuth } =
  submissionModule;

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

  it("validates API key IDs and resolves AuthKey_<id>.p8 via API_PRIVATE_KEYS_DIR or APPLE_API_KEY_PATH", () => {
    expect(() =>
      appStoreCredentials({ APPLE_API_KEY: "../bad", APPLE_API_ISSUER: "issuer-uuid" }),
    ).toThrow(/uppercase alphanumeric/);

    const keyDir = mkdtempSync(path.join(tmpdir(), "imgconvert-mas-keys-"));
    temporaryDirs.push(keyDir);
    writeFileSync(path.join(keyDir, "AuthKey_KEY1234567.p8"), "PRIVATE KEY");

    const fromDirCreds = appStoreCredentials({
      APPLE_API_KEY: "KEY1234567",
      APPLE_API_ISSUER: "issuer-uuid",
      API_PRIVATE_KEYS_DIR: keyDir,
    });
    const dirAuth = prepareAltoolAuth(fromDirCreds, {});
    expect(dirAuth.env.API_PRIVATE_KEYS_DIR).toBe(keyDir);
    dirAuth.cleanup();

    const singleKeyFile = path.join(keyDir, "custom.p8");
    writeFileSync(singleKeyFile, "PRIVATE KEY");
    const fromPathCreds = appStoreCredentials({
      APPLE_API_KEY: "KEY7654321",
      APPLE_API_ISSUER: "issuer-uuid",
      APPLE_API_KEY_PATH: singleKeyFile,
    });
    const stagedAuth = prepareAltoolAuth(fromPathCreds, {});
    const stagedDir = stagedAuth.env.API_PRIVATE_KEYS_DIR;
    expect(existsSync(path.join(stagedDir, "AuthKey_KEY7654321.p8"))).toBe(true);
    stagedAuth.cleanup();
    expect(existsSync(stagedDir)).toBe(false);

    expect(() =>
      prepareAltoolAuth(
        appStoreCredentials({
          APPLE_API_KEY: "MISSING123",
          APPLE_API_ISSUER: "issuer-uuid",
          API_PRIVATE_KEYS_DIR: keyDir,
        }),
        {},
      ),
    ).toThrow(/missing App Store Connect private key AuthKey_MISSING123\.p8/);
  });

  it("locates GPUI packager MAS output under dist/ when --pkg is omitted", () => {
    const fakeRoot = mkdtempSync(path.join(tmpdir(), "imgconvert-mas-root-"));
    temporaryDirs.push(fakeRoot);
    writeFileSync(
      path.join(fakeRoot, "package.json"),
      JSON.stringify({ version: "0.4.0-alpha.1" }),
    );
    mkdirSync(path.join(fakeRoot, "dist"), { recursive: true });
    const pkgPath = path.join(fakeRoot, "dist", "ImgConvert_0.4.0-alpha.1_mas.pkg");
    writeFileSync(pkgPath, "pkg");

    expect(findMasPkg("", fakeRoot, path.join(fakeRoot, "apps", "gpui", "target"))).toBe(pkgPath);
  });
});
