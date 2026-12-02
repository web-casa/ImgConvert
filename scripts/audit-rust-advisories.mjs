#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Keep these lists in sync with root deny.toml and apps/gpui/deny.toml.
//
// Core/root exceptions cover only unmaintained-only upstream transitive crates
// with no direct replacement on the current toolchain line.
const rootIgnoredAdvisories = [
  { id: "RUSTSEC-2024-0436", reason: "paste (unmaintained transitive via image/codec stack)" },
];

// GPUI 0.3.15 (gpui-kit 0.12.0) additionally carries unmaintained-only advisories
// for instant, rustls-pemfile, rustybuzz, ttf-parser, chrono (RUSTSEC-2026-0543,
// still a direct dependency of gpui-pre 0.3.15), and the Linux ashpd/zbus stack
// (zbus_names / zvariant / zvariant_derive); remove RUSTSEC-2026-0543 once gpui-pre drops chrono.
const gpuiIgnoredAdvisories = [
  ...rootIgnoredAdvisories,
  { id: "RUSTSEC-2024-0384", reason: "instant (unmaintained transitive via gpui-pre)" },
  { id: "RUSTSEC-2025-0134", reason: "rustls-pemfile (unmaintained transitive via gpui-pre)" },
  { id: "RUSTSEC-2026-0192", reason: "rustybuzz (unmaintained transitive via gpui-pre)" },
  { id: "RUSTSEC-2026-0206", reason: "ttf-parser (unmaintained transitive via gpui-pre)" },
  { id: "RUSTSEC-2026-0370", reason: "zbus_names (unmaintained Linux ashpd/zbus stack)" },
  { id: "RUSTSEC-2026-0371", reason: "zvariant (unmaintained Linux ashpd/zbus stack)" },
  { id: "RUSTSEC-2026-0372", reason: "zvariant_derive (unmaintained Linux ashpd/zbus stack)" },
  { id: "RUSTSEC-2026-0543", reason: "chrono (unmaintained direct dep of gpui-pre 0.3.15)" },
];

const auditTargets = [
  ["core workspace", path.join(repoRoot, "Cargo.lock"), rootIgnoredAdvisories],
  ["GPUI shell", path.join(repoRoot, "apps", "gpui", "Cargo.lock"), gpuiIgnoredAdvisories],
  ["fuzz workspace", path.join(repoRoot, "fuzz", "Cargo.lock"), rootIgnoredAdvisories],
  [
    "updater-signature-verifier",
    path.join(repoRoot, "tools", "updater-signature-verifier", "Cargo.lock"),
    rootIgnoredAdvisories,
  ],
  [
    "gpui-updater-interop",
    path.join(repoRoot, "tools", "gpui-updater-interop", "Cargo.lock"),
    rootIgnoredAdvisories,
  ],
];

const failedTargets = [];

for (const [label, lockfile, ignores] of auditTargets) {
  console.log(`Auditing ${label}: ${path.relative(repoRoot, lockfile)}`);
  const result = spawnSync(
    "cargo",
    ["audit", "--file", lockfile, ...ignores.flatMap(({ id }) => ["--ignore", id])],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );

  if (result.error) {
    console.error(`${label}: ${result.error.message}`);
    failedTargets.push(`${label} (${result.error.message})`);
    continue;
  }
  if (result.status !== 0) {
    failedTargets.push(`${label} (exit ${result.status ?? 1})`);
  }
}

if (failedTargets.length > 0) {
  console.error(`Rust advisory audit failed for: ${failedTargets.join(", ")}`);
  process.exit(1);
}
