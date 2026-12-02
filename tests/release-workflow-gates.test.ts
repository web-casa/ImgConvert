// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- Production release tools are plain ESM.
const windowsAssetsModule = await import("../scripts/windows-release-assets.mjs");
const { windowsReleaseLanguages } = windowsAssetsModule;
// @ts-expect-error -- Production release tools are plain ESM.
const releaseAssetsModule = await import("../scripts/github-release-assets.mjs");
const { missingReleaseEvidenceWorkflows, releaseEvidenceWorkflows } = releaseAssetsModule;

function readWorkflow(fileName: string): string {
  return readFileSync(path.join(".github", "workflows", fileName), "utf8");
}

function splitWorkflowSteps(workflowText: string): string[] {
  const stepsIndex = workflowText.indexOf("    steps:\n");
  expect(stepsIndex).toBeGreaterThan(-1);
  return workflowText
    .slice(stepsIndex + "    steps:\n".length)
    .split(/\n(?= {6}- )/u)
    .map((block) => block.trim());
}

describe("release workflow gates", () => {
  it.each(["x64", "arm64"])(
    "validates bilingual %s Windows installer bundles through windows-release-assets.mjs",
    (arch) => {
      const root = mkdtempSync(path.join(tmpdir(), "imgconvert-windows-gate-"));
      try {
        mkdirSync(path.join(root, "msi"));
        mkdirSync(path.join(root, "nsis"));
        expect(windowsReleaseLanguages).toEqual(["en-US", "zh-CN"]);
        for (const language of windowsReleaseLanguages) {
          writeFileSync(
            path.join(root, "msi", `ImgConvert_1.2.3_${arch}_${language}.msi`),
            "installer",
          );
        }
        writeFileSync(path.join(root, "nsis", `ImgConvert_1.2.3_${arch}-setup.exe`), "installer");
        const check = () =>
          spawnSync(
            process.execPath,
            [
              "scripts/windows-release-assets.mjs",
              `--bundle-root=${root}`,
              "--release-tag=v1.2.3",
              `--architecture=${arch}`,
            ],
            { encoding: "utf8" },
          );
        expect(check().status).toBe(0);
        rmSync(path.join(root, "msi", `ImgConvert_1.2.3_${arch}_zh-CN.msi`));
        expect(check().status).not.toBe(0);
        // Three files alone are insufficient: a wrong language must still fail.
        writeFileSync(path.join(root, "msi", `ImgConvert_1.2.3_${arch}_fr-FR.msi`), "installer");
        expect(check().status).not.toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    "linux-release-assets-finalize.yml",
    "macos-notarization-finalize.yml",
    "windows-release-assets-finalize.yml",
    "browser-extension-release-assets-finalize.yml",
  ])("records independent evidence before append-only finalization in %s", (fileName) => {
    const workflow = readWorkflow(fileName);
    expect(workflow).toContain("github-release-assets-");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).not.toContain("gh release upload");
    expect(workflow).not.toContain("--draft=false");
    expect(workflow).toContain("isDraft");

    const steps = splitWorkflowSteps(workflow);
    const record = steps.findIndex((step) => step.includes("scripts/github-release-evidence.mjs"));
    const upload = steps.findIndex(
      (step) =>
        step.includes("actions/upload-artifact@") && step.includes("imgconvert-release-evidence-"),
    );
    const append = steps.findIndex((step) =>
      step.includes("scripts/append-github-release-assets.mjs"),
    );
    expect(record).toBeGreaterThan(0);
    expect(upload).toBeGreaterThan(record);
    expect(append).toBeGreaterThan(upload);
    expect(steps[upload]).toContain("retention-days: 90");
    expect(steps[append]).not.toContain("always()");
    if (fileName === "macos-notarization-finalize.yml") {
      expect(workflow).toContain(
        "runs-on: ${{ inputs.architecture == 'x64' && 'macos-15-intel' || 'macos-15' }}",
      );
      const dmgVerify = steps.findIndex(
        (step) =>
          step.includes("scripts/check-macos-bundle-artifacts.mjs") &&
          step.includes("--install-smoke"),
      );
      expect(dmgVerify).toBeGreaterThan(0);
      expect(dmgVerify).toBeLessThan(record);
      expect(steps[record]).toContain("notarization_status == 'Accepted'");
    }
  });

  it("keeps release-updater.yml draft-only, GPUI latest-v2.json, build-commit bound, and evidence-backed", () => {
    const workflow = readWorkflow("release-updater.yml");
    expect(workflow).toContain("github-release-assets-${{ inputs.tag }}");
    expect(workflow).toContain("latest-v2.json");
    expect(workflow).toContain("source_sha: ${{ steps.verify_tag.outputs.source_sha }}");
    expect(workflow).not.toContain("draft_release");
    expect(workflow).not.toContain("softprops/action-gh-release");
    expect(workflow).not.toContain("--draft=false");
    expect(workflow).not.toContain("latest.json");

    const publishJobIndex = workflow.indexOf("\n  publish-release:\n");
    expect(publishJobIndex).toBeGreaterThan(-1);
    const publishJob = workflow.slice(publishJobIndex);
    expect(publishJob).toContain("ref: ${{ needs.linux-updater.outputs.source_sha }}");
    expect(publishJob).toContain("verifyRemoteTag");
    const publishSteps = splitWorkflowSteps(publishJob);
    const record = publishSteps.findIndex((step) =>
      step.includes("scripts/github-release-evidence.mjs"),
    );
    const upload = publishSteps.findIndex(
      (step) =>
        step.includes("actions/upload-artifact@") &&
        step.includes("imgconvert-release-evidence-updater-"),
    );
    const createDraft = publishSteps.findIndex((step) => step.includes("gh release create"));
    expect(record).toBeGreaterThan(0);
    expect(upload).toBeGreaterThan(record);
    expect(createDraft).toBeGreaterThan(upload);
    expect(publishSteps[upload]).toContain("retention-days: 90");
    expect(publishSteps[createDraft]).toContain("--draft --verify-tag");
    expect(publishSteps[createDraft]).toContain(
      "cmp release-publish-assets/SHA256SUMS release-checksum-assets/SHA256SUMS",
    );
  });

  it("keeps evidence verification, producer preflight, dry-run default, and final snapshot check in the only publisher", () => {
    const workflow = readWorkflow("github-release-publish.yml");
    expect(workflow).toContain("actions: read");
    expect(workflow).toContain("contents: write");
    expect(workflow).toContain("github-release-assets-${{ inputs.release_tag }}");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).toMatch(/dry_run:\s*\n[\s\S]*?default:\s*true\b/u);
    expect(workflow).toContain("browser-extension/package.json");
    expect(workflow).toContain("missingReleaseEvidenceWorkflows");

    const completeRepo = mkdtempSync(path.join(tmpdir(), "imgconvert-producers-complete-"));
    try {
      mkdirSync(path.join(completeRepo, ".github", "workflows"), { recursive: true });
      for (const workflowFile of Object.values(releaseEvidenceWorkflows) as string[]) {
        writeFileSync(path.join(completeRepo, ".github", "workflows", workflowFile), "name: ok\n");
      }
      expect(missingReleaseEvidenceWorkflows(completeRepo)).toEqual([]);
    } finally {
      rmSync(completeRepo, { recursive: true, force: true });
    }
    // All five required release evidence producer workflows are now in place.
    expect(missingReleaseEvidenceWorkflows(".")).toEqual([]);

    const steps = splitWorkflowSteps(workflow);
    const verify = steps.find((step) => step.includes("Download and verify complete candidate"));
    const dryRun = steps.find((step) => step.includes("Record dry-run verification summary"));
    const publish = steps.find((step) => step.includes("Publish verified complete Release"));
    expect(verify).toBeDefined();
    expect(dryRun).toBeDefined();
    expect(publish).toBeDefined();
    expect(verify!).toContain("scripts/verify-github-release-publication.mjs");
    expect(verify!).toContain("--source-sha=");
    expect(dryRun!).toContain("if: ${{ inputs.dry_run }}");
    expect(dryRun!).toContain("--check-snapshot=");
    expect(dryRun!).not.toContain("--draft=false");
    expect(publish!).toContain("if: ${{ !inputs.dry_run }}");
    expect(publish!.indexOf("--check-snapshot=")).toBeLessThan(publish!.indexOf("gh release edit"));
    expect(publish!).toContain("--draft=false");

    const otherWorkflows = readdirSync(path.join(".github", "workflows")).filter(
      (name) => name.endsWith(".yml") && name !== "github-release-publish.yml",
    );
    for (const fileName of otherWorkflows) {
      expect(readWorkflow(fileName), `${fileName} must not publish non-draft`).not.toContain(
        "--draft=false",
      );
    }
  });

  it("keeps gpui-macos-gui-smoke.yml free-runner x64/arm64, DMG-verified, GPU-probed, and Actions-artifact-only", () => {
    const workflow = readWorkflow("gpui-macos-gui-smoke.yml");
    expect(workflow).toMatch(/permissions:\s*\n\s*contents:\s*read\b/u);
    expect(workflow).not.toContain("contents: write");
    expect(workflow).not.toContain("gh release");
    expect(workflow).not.toContain("softprops/action-gh-release");
    expect(workflow).toContain("runs-on: ${{ matrix.runner }}");
    expect(workflow).toContain('"macos-15-intel"');
    expect(workflow).toContain('"macos-15"');
    expect(workflow).toMatch(/architecture:\s*\n[\s\S]*?default:\s*both\b/u);
    expect(workflow).toMatch(/upload_dmg:\s*\n[\s\S]*?default:\s*true\b/u);

    const steps = splitWorkflowSteps(workflow);
    const clippyTest = steps.findIndex((step) =>
      step.includes("Targeted macOS clippy and unit tests"),
    );
    const buildVerify = steps.findIndex((step) =>
      step.includes("Build, package, and verify the GPUI app"),
    );
    const gpuProbe = steps.findIndex((step) => step.includes("Probe Metal GPU readiness"));
    const launch = steps.findIndex((step) => step.includes("Launch the app, import and convert"));
    const uploadDmg = steps.findIndex((step) => step.includes("Upload ad-hoc test DMG artifact"));

    expect(clippyTest).toBeGreaterThan(0);
    expect(buildVerify).toBeGreaterThan(clippyTest);
    expect(gpuProbe).toBeGreaterThan(buildVerify);
    expect(launch).toBeGreaterThan(gpuProbe);
    expect(uploadDmg).toBeGreaterThan(launch);

    expect(steps[buildVerify]).toContain("scripts/check-macos-bundle-artifacts.mjs");
    expect(steps[buildVerify]).toContain("--bundles=dmg");
    expect(steps[buildVerify]).toContain('--artifact="$dmg"');
    expect(steps[buildVerify]).toContain('--expected-architectures="${{ matrix.uname_arch }}"');
    expect(steps[buildVerify]).not.toContain("--require-signed");

    expect(steps[gpuProbe]).toContain("IMGCONVERT_GPU_PROBE_ONLY=1");
    expect(steps[gpuProbe]).toContain("^imgconvert metal probe: available devices=");

    expect(steps[uploadDmg]).toContain("if: ${{ success() && inputs.upload_dmg }}");
    expect(steps[uploadDmg]).toContain("adhoc-dmg-test-only-");
    expect(steps[uploadDmg]).toContain("retention-days: 7");
  });

  it("validates --target values in scripts/smoke-macos-runtime.mjs", () => {
    const invalid = spawnSync(
      process.execPath,
      [
        "scripts/smoke-macos-runtime.mjs",
        "--allow-non-macos",
        "--skip-benchmark",
        "--skip-heic",
        "--target=mips64-unknown-darwin",
      ],
      { encoding: "utf8" },
    );
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain("unsupported --target value");
  });
});
