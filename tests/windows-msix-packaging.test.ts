// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packScript = readFileSync(path.join(repoRoot, "scripts", "pack-windows-msix.mjs"), "utf8");
const storeWorkflow = readFileSync(
  path.join(repoRoot, ".github", "workflows", "windows-store-release.yml"),
  "utf8",
);

describe("Windows MSIX packaging contract", () => {
  it("round-trips a packed MSIX instead of invoking an unsupported MakeAppx command", () => {
    expect(packScript).toContain("inspectPackedMsix(makeappx, output, manifest, architecture)");
    expect(packScript).toContain('["unpack", "/p", output, "/d", inspectionDir]');
    expect(packScript).not.toContain('["validate", "/p", output]');
  });

  it("checks the packaged identity, executable architecture, and Store assets", () => {
    expect(packScript).toContain("packed MSIX Identity");
    expect(packScript).toContain("packed MSIX ImgConvert.exe architecture");
    expect(packScript).toContain("unpacked MSIX does not contain Store asset");
  });

  it("rejects pre-GPUI legacy tags explicitly and reads pnpm version from packageManager", () => {
    expect(storeWorkflow).toContain("Verify trusted workflow ref");
    expect(storeWorkflow).toContain("Verify GPUI Store release tag");
    expect(storeWorkflow).toContain('Test-Path "apps/gpui/Cargo.toml"');
    expect(storeWorkflow).not.toMatch(/pnpm\/action-setup@[^\n]+\n\s+with:\n\s+version:/u);
  });
});
