// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error -- The production CLI intentionally remains a plain ESM script.
const notarizationModule = await import("../scripts/notarize-macos-dmg.mjs");
const {
  createNotarizationReceipt,
  normalizeNotarizationStatus,
  notaryCredentials,
  parseOptions,
  validateNotarizationReceipt,
  withRetries,
} = notarizationModule;

const submissionId = "7ae6f6bf-774b-45b7-8202-3c44b3b818f0";
const source = {
  repository: "web-casa/ImgConvert",
  runId: "32354919301",
  workflow: "macOS Smoke",
  workflowRunSha: "15e04111ed489751baadeb9332085fe175f7efb7",
  sourceSha: "15e04111ed489751baadeb9332085fe175f7efb7",
  releaseTag: null,
  publishRelease: false,
};
const fixtureDirectories: string[] = [];

afterEach(() => {
  for (const directory of fixtureDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("macOS notarization receipt", () => {
  it("round-trips a receipt and verifies its source", () => {
    const dmg = fixtureDmg("signed-dmg");
    const receipt = createNotarizationReceipt({ submissionId, dmgPath: dmg, source });

    expect(
      validateNotarizationReceipt(receipt, dmg, {
        repository: source.repository,
        runId: source.runId,
        workflowRunSha: source.workflowRunSha,
      }),
    ).toEqual(receipt);
  });

  it("rejects a modified DMG", () => {
    const dmg = fixtureDmg("signed-dmg");
    const receipt = createNotarizationReceipt({ submissionId, dmgPath: dmg, source });
    writeFileSync(dmg, "tampered-dmg");

    expect(() => validateNotarizationReceipt(receipt, dmg)).toThrow(/size|SHA-256/);
  });

  it("rejects source-run mismatches", () => {
    const dmg = fixtureDmg("signed-dmg");
    const receipt = createNotarizationReceipt({ submissionId, dmgPath: dmg, source });

    expect(() => validateNotarizationReceipt(receipt, dmg, { runId: "999999" })).toThrow(
      /source runId/,
    );
  });

  it("enforces explicitly absent release metadata", () => {
    const dmg = fixtureDmg("signed-dmg");
    const receipt = createNotarizationReceipt({
      submissionId,
      dmgPath: dmg,
      source: { ...source, releaseTag: "v0.2.0" },
    });

    expect(() => validateNotarizationReceipt(receipt, dmg, { releaseTag: null })).toThrow(
      /source releaseTag/,
    );
  });

  it("requires a receipt for asynchronous submission", () => {
    expect(() => parseOptions(["--submit-only"], {})).toThrow(/requires --receipt/);
    expect(parseOptions(["--submit-only", "--receipt=receipt.json"], {}).mode).toBe("submit");
    expect(parseOptions(["--submit-only", "--help"], {}).help).toBe(true);
  });

  it("keeps asynchronous modes mutually exclusive", () => {
    expect(() =>
      parseOptions(["--submit-only", "--finalize", "--receipt=receipt.json"], {}),
    ).toThrow(/mutually exclusive/);
  });

  it("normalizes explicit architecture verification for cross-architecture finalization", () => {
    expect(parseOptions(["--expected-architectures=x64,arm64"], {})).toMatchObject({
      expectedArchitectures: ["x86_64", "arm64"],
    });
    expect(() => parseOptions(["--expected-architectures="], {})).toThrow(/at least one/);
    expect(() => parseOptions(["--expected-architectures=arm64,aarch64"], {})).toThrow(/duplicate/);
    expect(() => parseOptions(["--expected-architectures=ppc64"], {})).toThrow(/unsupported/);
  });

  it("requires a valid release tag when publication is requested", () => {
    const dmg = fixtureDmg("signed-dmg");

    expect(() =>
      createNotarizationReceipt({
        submissionId,
        dmgPath: dmg,
        source: { ...source, releaseTag: null, publishRelease: true },
      }),
    ).toThrow(/requires a release tag/);
  });

  it("accepts only documented terminal and pending statuses", () => {
    expect(normalizeNotarizationStatus("Accepted")).toBe("Accepted");
    expect(normalizeNotarizationStatus("In Progress")).toBe("In Progress");
    expect(() => normalizeNotarizationStatus("Unknown")).toThrow(/unexpected/);
  });

  it("never places plaintext APPLE_PASSWORD into notarytool argv and rejects --password=", () => {
    const args = notaryCredentials({
      appleId: "publisher@example.com",
      password: "super-secret-password",
      teamId: "TEAM123456",
    });
    expect(args).toEqual([
      "--apple-id",
      "publisher@example.com",
      "--password",
      "@env:APPLE_PASSWORD",
      "--team-id",
      "TEAM123456",
    ]);
    expect(args.join(" ")).not.toContain("super-secret-password");
    expect(() => parseOptions(["--password=secret"], {})).toThrow(/unknown argument/);
  });
});

function fixtureDmg(contents: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "imgconvert-notary-"));
  fixtureDirectories.push(directory);
  const dmg = path.join(directory, "ImgConvert.dmg");
  writeFileSync(dmg, contents);
  return dmg;
}

describe("stapling retries", () => {
  it("retries a transient failure with backoff and returns the success", () => {
    const delays: number[] = [];
    let calls = 0;
    const result = withRetries(
      () => {
        calls += 1;
        if (calls < 3) throw new Error("stapler staple failed with exit code 68");
        return "stapled";
      },
      { sleep: (ms: number) => delays.push(ms) },
    );
    expect(result).toBe("stapled");
    expect(calls).toBe(3);
    expect(delays).toEqual([15_000, 30_000]);
  });

  it("rethrows the last failure once the tries are used up", () => {
    const delays: number[] = [];
    expect(() =>
      withRetries(
        (tryNumber: number) => {
          throw new Error(`failure ${tryNumber}`);
        },
        { sleep: (ms: number) => delays.push(ms) },
      ),
    ).toThrow("failure 4");
    expect(delays).toEqual([15_000, 30_000, 60_000]);
  });
});
